/**
 * @spfn/auth - 3-Stage Zero-Downtime Email PII Migration & PG16 NOSUPERUSER 2-Role Replay (#523)
 *
 * Covers:
 * 1. Stage 1 (`strictTokenOnly: false`): Legacy plaintext rows across all 8 email-bearing
 *    `spfn_auth` tables coexist with new `val_e_*` token writes; dual-read login/lookup
 *    works on unbackfilled rows; duplicate creation against an unbackfilled legacy row is rejected.
 * 2. Stage 2 (`backfillIdentityPiiEmails({ batchSize: 2 })`): Bounded batched tokenization
 *    across all 8 tables; phone targets untouched; `deleted-*@deleted.invalid` scrubbed to `NULL`;
 *    case-conflict pair on `users` isolated and logged by numeric user IDs ONLY (zero PII in logs);
 *    conflict resolution + 2x idempotent re-run (`auth_metadata` `'auth:identity_pii_email_backfill' = 'done'`).
 * 3. Stage 3 (`verifyIdentityPiiZeroPlaintext()` + `strictTokenOnly: true`): Zero plaintext and
 *    zero missing digests across all 8 tables; logins/lookups/sends succeed; manually injected
 *    plaintext email throws `PlaintextEmailDisallowedError` on read without quoting the email.
 * 4. Real PostgreSQL 16 `NOSUPERUSER` 2-role (`spfn_auth_523_role_a` -> `spfn_auth_523_role_b`)
 *    migration + `privileges.json` replay (2x) + least-privilege app role read/write/sequence verification.
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import os from 'node:os';
import { drizzle } from 'drizzle-orm/postgres-js';
import { eq, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sendEmail = vi.fn().mockResolvedValue({ success: true });
const sendSMS = vi.fn().mockResolvedValue({ success: true });

vi.mock('@spfn/notification/server', async (importOriginal) =>
{
    const actual = await importOriginal<typeof import('@spfn/notification/server')>();

    return {
        ...actual,
        sendEmail: (...args: unknown[]) => sendEmail(...args),
        sendSMS: (...args: unknown[]) => sendSMS(...args),
    };
});

import { AccountAlreadyExistsError, VerificationTokenTargetMismatchError } from '@spfn/auth/errors';
import {
    applyAppPrivileges,
    DEFAULT_APP_PRIVILEGES,
    functionMigrationsTable,
    pendingFunctionMigrations,
    readMigrationsAppPrivileges,
    type AppTablePrivileges,
} from '@spfn/core/db';
import { ConflictError } from '@spfn/core/errors';
import { clearTables, getTestDb, isDatabaseAvailable, setupTestDb, teardownTestDb } from '../helpers/db';
import { authMigrationContaining, authMigrations, MIGRATIONS_FOLDER } from '../helpers/migrations';
import {
    accountExistsNotices,
    authMetadata,
    mfaChallenges,
    passwordResetTokens,
    signupLinkTokens,
    userInvitations,
    userPublicKeys,
    users,
    userSocialAccounts,
    verificationCodes,
} from '@/server/entities';
import { hashPassword } from '@/server/helpers/password';
import { __resetChannelsForTests, configureChannels } from '@/server/lib/channels-config';
import { __resetDeletionForTests, configureDeletion } from '@/server/lib/deletion-config';
import { generateKeyPair } from '@/server/lib/crypto';
import { hashCredential } from '@/server/lib/link-credentials';
import { authLogger } from '@/server/logger';
import {
    authMetadataRepository,
    backfillIdentityPiiEmails,
    cancelAccountDeletionService,
    completePasswordResetService,
    configureIdentityPii,
    confirmPasswordResetService,
    confirmSignupLinkService,
    createInvitation,
    formatDigestTarget,
    getRoleByName,
    IDENTITY_PII_EMAIL_BACKFILL_METADATA_KEY,
    initializeAuth,
    invitationsRepository,
    isEmailPiiToken,
    listRoleEmailDomainViolations,
    loginService,
    PlaintextEmailDisallowedError,
    purgeUserService,
    registerService,
    requestAccountDeletionService,
    resetIdentityPiiConfig,
    resolveRoleInForce,
    resolveStoredEmailPlaintext,
    sendVerificationCodeService,
    startPasskeyEnrollmentService,
    startTotpEnrolmentService,
    updateUserService,
    usersRepository,
    verificationCodesRepository,
    verifyCodeService,
    verifyIdentityPiiZeroPlaintext,
    type IdentityPiiPort,
    type PrincipalCredential,
} from '@/server';
import { isUniqueViolation } from '@/server/lib/unique-violation';
import { issuePasswordResetLink, issueSignupLink } from '@/server/services/link-mail.service';

const dbAvailable = await isDatabaseAvailable();
const PASSWORD = 'MigrationPassword123!';

const CROCKFORD_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

function randomCrockford26(): string
{
    const bytes = randomBytes(26);
    let out = '';
    for (let i = 0; i < 26; i += 1)
    {
        out += CROCKFORD_ALPHABET[bytes[i]! & 31];
    }

    return out;
}

/**
 * Self-contained AES-256-GCM + HMAC-SHA256 `IdentityPiiPort` test vault
 * (zero external dependency, tracks held/destroyed subjects and lookup calls).
 */
function createTestVaultPort()
{
    const encKey = createHmac('sha256', 'migration-vault-enc').update('v1').digest();
    const lookupKey = createHmac('sha256', 'migration-vault-lookup').update('v1').digest();

    interface StoredEntry
    {
        subjectId: string;
        token: string;
        iv: Buffer;
        tag: Buffer;
        ciphertext: Buffer | null;
        retentionUntil: Date | null;
        destroyed: boolean;
    }

    const byToken = new Map<string, StoredEntry>();
    const tokensBySubject = new Map<string, Set<string>>();
    const sendLog: Array<{ token: string; reason?: string }> = [];
    let nextDestructionId = 1;

    const port: IdentityPiiPort = {
        formatUserActorId: userId => `user:${userId}`,
        parseUserActorId: actorId => (actorId?.startsWith('user:') ? actorId.slice(5) : null),

        async lookupDigestForAuthEmail(email: string): Promise<Buffer>
        {
            const normalized = email.normalize('NFC').trim().toLowerCase();
            if (!/^[^\s@\u0000]+@[^\s@\u0000]+\.[^\s@\u0000]+$/.test(normalized))
            {
                throw Object.assign(new Error('Invalid email address'), { statusCode: 400 });
            }

            return createHmac('sha256', lookupKey).update(normalized).digest();
        },

        async protectAccountEmail(input)
        {
            const normalized = input.email.normalize('NFC').trim().toLowerCase();
            const lookupDigest = await port.lookupDigestForAuthEmail(normalized);
            const subjectId = input.subjectId ?? `sub_${randomCrockford26()}`;

            // Reuse existing live token under the same subject if plaintext matches
            const existingSet = tokensBySubject.get(subjectId);
            if (existingSet)
            {
                for (const existingToken of existingSet)
                {
                    const entry = byToken.get(existingToken);
                    if (entry && !entry.destroyed && entry.ciphertext)
                    {
                        const decipher = createDecipheriv('aes-256-gcm', encKey, entry.iv);
                        decipher.setAuthTag(entry.tag);
                        const opened = Buffer.concat([decipher.update(entry.ciphertext), decipher.final()]).toString('utf8');
                        if (opened === normalized)
                        {
                            return { subjectId, emailToken: existingToken, lookupDigest };
                        }
                    }
                }
            }

            const token = `val_e_${randomCrockford26()}`;
            const iv = randomBytes(12);
            const cipher = createCipheriv('aes-256-gcm', encKey, iv);
            const ciphertext = Buffer.concat([cipher.update(normalized, 'utf8'), cipher.final()]);
            const tag = cipher.getAuthTag();
            const retentionUntil = input.retentionUntil
                ? (input.retentionUntil instanceof Date ? input.retentionUntil : new Date(input.retentionUntil))
                : null;

            byToken.set(token, {
                subjectId,
                token,
                iv,
                tag,
                ciphertext,
                retentionUntil,
                destroyed: false,
            });
            if (!tokensBySubject.has(subjectId))
            {
                tokensBySubject.set(subjectId, new Set());
            }
            tokensBySubject.get(subjectId)!.add(token);

            return { subjectId, emailToken: token, lookupDigest };
        },

        async openAccountEmailForSend(emailToken, options)
        {
            const entry = byToken.get(emailToken);
            if (!entry || entry.destroyed || !entry.ciphertext)
            {
                return null;
            }
            const decipher = createDecipheriv('aes-256-gcm', encKey, entry.iv);
            decipher.setAuthTag(entry.tag);
            const plaintext = Buffer.concat([decipher.update(entry.ciphertext), decipher.final()]).toString('utf8');

            if (options?.recordSend)
            {
                sendLog.push({ token: emailToken, reason: options.reason });
            }

            return plaintext;
        },

        async destroyAccountSubject(subjectId)
        {
            const set = tokensBySubject.get(subjectId);
            const destroyedTokens: string[] = [];
            if (set)
            {
                for (const token of set)
                {
                    const entry = byToken.get(token);
                    if (entry && !entry.destroyed)
                    {
                        entry.ciphertext = null;
                        entry.destroyed = true;
                        destroyedTokens.push(token);
                    }
                }
            }

            return {
                destructionRecordId: nextDestructionId++,
                destroyedTokens,
            };
        },
    };

    return { port, byToken, tokensBySubject, sendLog };
}

function createDeviceMaterial(label: string)
{
    const pair = generateKeyPair('ES256');

    return {
        keyId: `${label}-${randomUUID()}`,
        publicKey: pair.publicKey,
        privateKey: pair.privateKey,
        fingerprint: pair.fingerprint,
        algorithm: 'ES256' as const,
    };
}

describe.skipIf(!dbAvailable)('3-stage zero-downtime email PII migration & NOSUPERUSER 2-role replay (#523)', () =>
{
    beforeAll(async () =>
    {
        await setupTestDb();
        process.env.SPFN_AUTH_SESSION_SECRET = 'migration-test-session-secret-min-32-chars!';
        process.env.SPFN_AUTH_VERIFICATION_TOKEN_SECRET = 'migration-test-verification-secret-32-chars!';
        process.env.SPFN_AUTH_MFA_ISSUER = 'SPFN Migration Test';
        process.env.SPFN_APP_URL = 'https://app.example.com';
    });

    afterAll(async () =>
    {
        resetIdentityPiiConfig();
        __resetChannelsForTests();
        __resetDeletionForTests();
        delete process.env.SPFN_AUTH_MFA_ISSUER;
        delete process.env.SPFN_AUTH_ROLE_EMAIL_DOMAINS;
        delete process.env.SPFN_AUTH_PASSKEY_RP_ID;
        delete process.env.SPFN_AUTH_PASSKEY_ORIGINS;
        delete process.env.SPFN_AUTH_TOKEN_ENCRYPTION_KEYS;
        await teardownTestDb();
    });

    beforeEach(async () =>
    {
        resetIdentityPiiConfig();
        __resetChannelsForTests();
        __resetDeletionForTests();
        delete process.env.SPFN_AUTH_ROLE_EMAIL_DOMAINS;
        delete process.env.SPFN_AUTH_PASSKEY_RP_ID;
        delete process.env.SPFN_AUTH_PASSKEY_ORIGINS;
        delete process.env.SPFN_AUTH_TOKEN_ENCRYPTION_KEYS;
        configureChannels({ invitations: true });
        sendEmail.mockReset();
        sendEmail.mockResolvedValue({ success: true });
        sendSMS.mockReset();
        sendSMS.mockResolvedValue({ success: true });
        await clearTables(getTestDb());
        await getTestDb().execute(sql`TRUNCATE TABLE spfn_auth.mfa_challenges, spfn_auth.mfa_totp RESTART IDENTITY CASCADE`);
        await initializeAuth();
    });

    afterEach(() =>
    {
        vi.restoreAllMocks();
    });

    it('executes Stage 1 dual-read/token-write -> Stage 2 batched backfill with conflict isolation -> Stage 3 strictTokenOnly cutover across all 8 tables', async () =>
    {
        const db = getTestDb();
        const userRole = (await getRoleByName('user'))!;
        const adminRole = (await getRoleByName('admin'))!;
        const superadminRole = (await getRoleByName('superadmin'))!;
        const hashedPassword = await hashPassword(PASSWORD);
        const futureExpiry = new Date(Date.now() + 3_600_000);

        // ====================================================================
        // Seed legacy plaintext data across ALL 8 email-bearing spfn_auth tables
        // ====================================================================

        // 1. users (normal lowercase, mixed-case, email+phone, phone-only, case-conflict pair, anonymized deleted placeholder)
        const [superadmin] = await db.insert(users).values({
            email: 'root@legacy.example.com',
            passwordHash: hashedPassword,
            roleId: superadminRole.id,
            emailVerifiedAt: new Date(),
            passwordChangeRequired: false,
            status: 'active',
        }).returning();

        const [alice] = await db.insert(users).values({
            email: 'alice@legacy.example.com',
            passwordHash: hashedPassword,
            roleId: userRole.id,
            emailVerifiedAt: new Date(),
            passwordChangeRequired: false,
            status: 'active',
        }).returning();

        const [bobMixed] = await db.insert(users).values({
            email: 'Bob.Mixed@Legacy.Example.com',
            passwordHash: hashedPassword,
            roleId: userRole.id,
            emailVerifiedAt: new Date(),
            passwordChangeRequired: false,
            status: 'active',
        }).returning();

        const [carolWithPhone] = await db.insert(users).values({
            email: 'carol@legacy.example.com',
            phone: '+821033334444',
            passwordHash: hashedPassword,
            roleId: userRole.id,
            emailVerifiedAt: new Date(),
            phoneVerifiedAt: new Date(),
            passwordChangeRequired: false,
            status: 'active',
        }).returning();

        const [phoneOnlyUser] = await db.insert(users).values({
            email: null,
            phone: '+821011112222',
            passwordHash: hashedPassword,
            roleId: userRole.id,
            phoneVerifiedAt: new Date(),
            passwordChangeRequired: false,
            status: 'active',
        }).returning();

        const [conflictUpper] = await db.insert(users).values({
            email: 'Conflict@Example.com',
            passwordHash: hashedPassword,
            roleId: userRole.id,
            emailVerifiedAt: new Date(),
            passwordChangeRequired: false,
            status: 'active',
        }).returning();

        const [conflictLower] = await db.insert(users).values({
            email: 'conflict@example.com',
            passwordHash: hashedPassword,
            roleId: userRole.id,
            emailVerifiedAt: new Date(),
            passwordChangeRequired: false,
            status: 'active',
        }).returning();

        const deletedSyntheticEmail = 'deleted-00000000-0000-4000-8000-000000000099@deleted.invalid';
        const [deletedUser] = await db.insert(users).values({
            email: deletedSyntheticEmail,
            passwordHash: null,
            roleId: userRole.id,
            status: 'active',
            deletion: 'deleted',
            deletedAt: new Date(),
            deletedBy: 'system:auth.deletion.purge',
        }).returning();

        // 2. verification_codes (2 email rows + 1 phone row)
        await db.insert(verificationCodes).values([
            {
                target: 'legacy.code1@example.com',
                targetType: 'email',
                code: '111222',
                purpose: 'registration',
                expiresAt: futureExpiry,
                attempts: 0,
            },
            {
                target: 'Legacy.Code2@Example.com',
                targetType: 'email',
                code: '333444',
                purpose: 'registration',
                expiresAt: futureExpiry,
                attempts: 0,
            },
            {
                target: '+821099990001',
                targetType: 'phone',
                code: '555666',
                purpose: 'registration',
                expiresAt: futureExpiry,
                attempts: 0,
            },
        ]);

        // 3. account_exists_notices (case-colliding email pair with distinct sentAt + 1 normal email + 1 phone)
        const olderSentAt = new Date('2026-12-10T00:00:00.000Z');
        const newerSentAt = new Date('2026-12-11T01:00:00.000Z');
        await db.insert(accountExistsNotices).values([
            { target: 'alice@legacy.example.com', sentAt: olderSentAt },
            { target: 'DupNotice@Example.com', sentAt: olderSentAt },
            { target: 'dupnotice@example.com', sentAt: newerSentAt },
            { target: '+821099990002', sentAt: olderSentAt },
        ]);

        // 4. signup_link_tokens (2 pending plaintext rows)
        const [legacySignup1] = await db.insert(signupLinkTokens).values([
            {
                email: 'signup.one@legacy.example.com',
                returnPath: '/welcome',
                expiresAt: futureExpiry,
            },
            {
                email: 'Signup.Two@Legacy.Example.com',
                returnPath: null,
                expiresAt: futureExpiry,
            },
        ]).returning();

        // 5. password_reset_tokens (2 pending plaintext rows)
        const [legacyReset1] = await db.insert(passwordResetTokens).values([
            {
                userId: alice!.id,
                email: 'alice@legacy.example.com',
                returnPath: '/login',
                expiresAt: futureExpiry,
            },
            {
                userId: bobMixed!.id,
                email: 'Bob.Mixed@Legacy.Example.com',
                returnPath: null,
                expiresAt: futureExpiry,
            },
        ]).returning();

        // 6. user_invitations (2 pending plaintext rows)
        await db.insert(userInvitations).values([
            {
                email: 'invite.one@legacy.example.com',
                tokenHash: hashCredential('legacy-invite-token-1'),
                roleId: adminRole.id,
                invitedBy: superadmin!.id,
                status: 'pending',
                expiresAt: futureExpiry,
            },
            {
                email: 'Invite.Two@Legacy.Example.com',
                tokenHash: hashCredential('legacy-invite-token-2'),
                roleId: userRole.id,
                invitedBy: superadmin!.id,
                status: 'pending',
                expiresAt: futureExpiry,
            },
        ]);

        // 7. user_social_accounts (one on alice, one on phoneOnlyUser where users.email is null)
        await db.insert(userSocialAccounts).values([
            {
                userId: alice!.id,
                provider: 'google',
                providerUserId: 'google-legacy-alice',
                providerEmail: 'alice@legacy.example.com',
            },
            {
                userId: phoneOnlyUser!.id,
                provider: 'kakao',
                providerUserId: 'kakao-legacy-phone-user',
                providerEmail: 'PhoneUser.Social@Legacy.Example.com',
            },
        ]);

        // 8. mfa_challenges (one email login_event + one phone-only login_event)
        await db.insert(userPublicKeys).values([
            {
                userId: alice!.id,
                keyId: 'legacy-mfa-key-1',
                publicKey: 'pub1',
                fingerprint: 'fp1',
                algorithm: 'ES256',
                isActive: false,
            },
            {
                userId: phoneOnlyUser!.id,
                keyId: 'legacy-mfa-key-2',
                publicKey: 'pub2',
                fingerprint: 'fp2',
                algorithm: 'ES256',
                isActive: false,
            },
        ]);
        await db.insert(mfaChallenges).values([
            {
                challengeHash: hashCredential('legacy-mfa-challenge-email'),
                userId: alice!.id,
                keyId: 'legacy-mfa-key-1',
                channel: 'password',
                keyEpoch: 0,
                loginEvent: {
                    provider: 'email',
                    email: 'alice@legacy.example.com',
                },
                expiresAt: futureExpiry,
            },
            {
                challengeHash: hashCredential('legacy-mfa-challenge-phone'),
                userId: phoneOnlyUser!.id,
                keyId: 'legacy-mfa-key-2',
                channel: 'password',
                keyEpoch: 0,
                loginEvent: {
                    provider: 'phone',
                    phone: '+821011112222',
                },
                expiresAt: futureExpiry,
            },
        ]);

        const preBackfillCheck = await verifyIdentityPiiZeroPlaintext();
        expect(preBackfillCheck.ok).toBe(false);
        expect(preBackfillCheck.remainingPlaintextByTable).toEqual({
            users: 7, // superadmin, alice, bobMixed, carolWithPhone, conflictUpper, conflictLower, deletedUser
            verification_codes: 2,
            account_exists_notices: 3,
            signup_link_tokens: 2,
            password_reset_tokens: 2,
            user_invitations: 2,
            user_social_accounts: 2,
            mfa_challenges: 1,
        });

        // ====================================================================
        // STAGE 1: Enable identityPii (strictTokenOnly: false) — Dual-Read + Token-Write
        // ====================================================================
        const vault = createTestVaultPort();
        configureIdentityPii({
            port: vault.port,
            strictTokenOnly: false,
            autoBackfillOnBoot: false,
            backfillBatchSize: 2,
        });

        // Dual-read login & lookup on unbackfilled legacy rows (including mixed-case!)
        const aliceStage1Login = await loginService({
            email: 'ALICE@LEGACY.EXAMPLE.COM',
            password: PASSWORD,
            ...createDeviceMaterial('stage1-alice'),
        });
        expect(aliceStage1Login.mfaRequired).toBe(false);
        expect(aliceStage1Login.userId).toBe(String(alice!.id));

        const bobStage1Login = await loginService({
            email: 'bob.mixed@legacy.example.com',
            password: PASSWORD,
            ...createDeviceMaterial('stage1-bob'),
        });
        expect(bobStage1Login.mfaRequired).toBe(false);
        expect(bobStage1Login.userId).toBe(String(bobMixed!.id));

        expect((await invitationsRepository.findPendingByEmail('INVITE.ONE@legacy.example.com'))).not.toBeNull();
        expect((await verificationCodesRepository.findValidByTargetAndPurpose(
            'legacy.code1@example.com',
            'registration',
            await vault.port.lookupDigestForAuthEmail('legacy.code1@example.com'),
        ))).not.toBeNull();

        // New write in Stage 1 creates val_e_* + digest
        const stage1NewUser = await usersRepository.create({
            email: 'Stage1.BrandNew@Example.com',
            passwordHash: hashedPassword as never,
            roleId: userRole.id,
            emailVerifiedAt: new Date(),
            passwordChangeRequired: false,
            status: 'active',
        });
        expect(isEmailPiiToken(stage1NewUser.email)).toBe(true);
        expect(stage1NewUser.emailLookupDigest).toEqual(
            await vault.port.lookupDigestForAuthEmail('stage1.brandnew@example.com'),
        );

        // Concurrent/direct duplicate creation of an email held by an unbackfilled legacy row is REJECTED!
        const dupAttempts = await Promise.allSettled([
            usersRepository.create({
                email: 'ALICE@legacy.example.com',
                passwordHash: hashedPassword as never,
                roleId: userRole.id,
                passwordChangeRequired: false,
                status: 'active',
            }),
            usersRepository.create({
                email: 'bob.mixed@legacy.example.com',
                passwordHash: hashedPassword as never,
                roleId: userRole.id,
                passwordChangeRequired: false,
                status: 'active',
            }),
        ]);
        expect(dupAttempts[0]!.status).toBe('rejected');
        expect(isUniqueViolation((dupAttempts[0] as PromiseRejectedResult).reason)).toBe(true);
        expect(dupAttempts[1]!.status).toBe('rejected');
        expect(isUniqueViolation((dupAttempts[1] as PromiseRejectedResult).reason)).toBe(true);

        // High-level registerService & createInvitation also reject addresses held by unbackfilled legacy rows
        await sendVerificationCodeService({
            target: 'legacy.code1@example.com',
            targetType: 'email',
            purpose: 'registration',
        });
        const [freshCodeRow] = await db
            .select()
            .from(verificationCodes)
            .where(eq(verificationCodes.code, '111222'));
        expect(freshCodeRow).toBeDefined();

        await expect(createInvitation({
            email: 'ALICE@legacy.example.com',
            roleId: userRole.id,
            invitedBy: superadmin!.id,
        })).rejects.toBeInstanceOf(ConflictError);

        // Verify registerService rejects against legacy row too
        await db.insert(verificationCodes).values({
            target: 'alice@legacy.example.com',
            targetType: 'email',
            code: '777888',
            purpose: 'registration',
            expiresAt: futureExpiry,
            attempts: 0,
        });
        const aliceVerify = await verifyCodeService({
            target: 'alice@legacy.example.com',
            targetType: 'email',
            code: '777888',
            purpose: 'registration',
        });
        await expect(registerService({
            email: 'ALICE@legacy.example.com',
            verificationToken: aliceVerify.verificationToken,
            password: PASSWORD,
            ...createDeviceMaterial('stage1-dup-reg'),
        })).rejects.toBeInstanceOf(AccountAlreadyExistsError);

        // ====================================================================
        // STAGE 2: Online Batched Backfill (batchSize: 2) with Conflict Isolation
        // ====================================================================
        const warnSpy = vi.spyOn(authLogger.service, 'warn');

        const firstBackfill = await backfillIdentityPiiEmails({ batchSize: 2 });

        expect(firstBackfill.completed).toBe(false);
        expect(firstBackfill.alreadyCompleted).toBe(false);
        expect(firstBackfill.scrubbedDeletedUsers).toBe(1);
        expect(firstBackfill.conflicts).toEqual([
            [conflictUpper!.id, conflictLower!.id].sort((a, b) => a - b),
        ]);

        // Conflict warning logs ONLY numeric user IDs — ZERO email substring!
        expect(warnSpy).toHaveBeenCalledTimes(1);
        const serializedWarnArgs = JSON.stringify(warnSpy.mock.calls);
        expect(serializedWarnArgs).toContain(String(conflictUpper!.id));
        expect(serializedWarnArgs).toContain(String(conflictLower!.id));
        expect(serializedWarnArgs.toLowerCase()).not.toContain('conflict@');
        expect(serializedWarnArgs.toLowerCase()).not.toContain('example.com');
        expect(serializedWarnArgs).not.toContain('@');

        // Metadata marker is NOT set while conflict pair remains
        expect(await authMetadataRepository.get(IDENTITY_PII_EMAIL_BACKFILL_METADATA_KEY)).toBeNull();

        // Deleted synthetic placeholder was scrubbed to NULL without creating any custody subject
        const scrubbedRow = await usersRepository.findByIdOnPrimary(deletedUser!.id);
        expect(scrubbedRow!.email).toBeNull();
        expect(scrubbedRow!.emailLookupDigest).toBeNull();
        expect(scrubbedRow!.emailSubjectId).toBeNull();
        for (const entry of vault.byToken.values())
        {
            const opened = await vault.port.openAccountEmailForSend(entry.token);
            expect(opened).not.toContain('deleted.invalid');
        }

        // Phone values on users, verification_codes, and account_exists_notices remain untouched!
        const carolAfter = await usersRepository.findByIdOnPrimary(carolWithPhone!.id);
        expect(isEmailPiiToken(carolAfter!.email)).toBe(true);
        expect(carolAfter!.phone).toBe('+821033334444');

        const phoneOnlyAfter = await usersRepository.findByIdOnPrimary(phoneOnlyUser!.id);
        expect(phoneOnlyAfter!.email).toBeNull();
        expect(phoneOnlyAfter!.phone).toBe('+821011112222');
        // phoneOnlyUser had a social account with providerEmail -> emailSubjectId was recorded!
        expect(phoneOnlyAfter!.emailSubjectId).toMatch(/^sub_/);

        const [phoneCodeRow] = await db
            .select()
            .from(verificationCodes)
            .where(eq(verificationCodes.target, '+821099990001'));
        expect(phoneCodeRow).toBeDefined();
        expect(phoneCodeRow!.targetType).toBe('phone');
        expect(phoneCodeRow!.targetLookupDigest).toBeNull();

        const [phoneNoticeRow] = await db
            .select()
            .from(accountExistsNotices)
            .where(eq(accountExistsNotices.target, '+821099990002'));
        expect(phoneNoticeRow).toBeDefined();

        // Case-colliding account_exists_notices ('DupNotice@Example.com' + 'dupnotice@example.com')
        // merged into one ed1:<hex> row preserving GREATEST(sent_at)!
        const dupNoticeDigestTarget = formatDigestTarget(
            await vault.port.lookupDigestForAuthEmail('dupnotice@example.com'),
        );
        const [mergedNotice] = await db
            .select()
            .from(accountExistsNotices)
            .where(eq(accountExistsNotices.target, dupNoticeDigestTarget));
        expect(mergedNotice).toBeDefined();
        expect(mergedNotice!.sentAt.toISOString()).toBe(newerSentAt.toISOString());

        // Only the 2 conflicting users remain in remainingPlaintextByTable; all other 7 tables are 0!
        const midReport = await verifyIdentityPiiZeroPlaintext();
        expect(midReport.ok).toBe(false);
        expect(midReport.remainingPlaintextByTable).toEqual({
            users: 2,
            verification_codes: 0,
            account_exists_notices: 0,
            signup_link_tokens: 0,
            password_reset_tokens: 0,
            user_invitations: 0,
            user_social_accounts: 0,
            mfa_challenges: 0,
        });

        // Resolve conflict (remove the duplicate uppercase variant) and re-run backfill TWICE idempotently
        await db.delete(users).where(eq(users.id, conflictUpper!.id));

        const secondBackfill = await backfillIdentityPiiEmails({ batchSize: 2 });
        expect(secondBackfill.completed).toBe(true);
        expect(secondBackfill.alreadyCompleted).toBe(false);
        expect(secondBackfill.conflicts).toEqual([]);
        expect(secondBackfill.tokenizedByTable.users).toBe(1);
        expect(await authMetadataRepository.get(IDENTITY_PII_EMAIL_BACKFILL_METADATA_KEY)).toBe('done');

        const thirdBackfill = await backfillIdentityPiiEmails({ batchSize: 2 });
        expect(thirdBackfill).toEqual({
            completed: true,
            alreadyCompleted: true,
            scrubbedDeletedUsers: 0,
            tokenizedByTable: {
                users: 0,
                verification_codes: 0,
                account_exists_notices: 0,
                signup_link_tokens: 0,
                password_reset_tokens: 0,
                user_invitations: 0,
                user_social_accounts: 0,
                mfa_challenges: 0,
            },
            conflicts: [],
        });

        // ====================================================================
        // STAGE 3: Zero-Plaintext Verification & strictTokenOnly: true Cutover
        // ====================================================================
        const stage3Report = await verifyIdentityPiiZeroPlaintext();
        expect(stage3Report).toEqual({
            ok: true,
            remainingPlaintextByTable: {
                users: 0,
                verification_codes: 0,
                account_exists_notices: 0,
                signup_link_tokens: 0,
                password_reset_tokens: 0,
                user_invitations: 0,
                user_social_accounts: 0,
                mfa_challenges: 0,
            },
            missingDigestsByTable: {
                users: 0,
                verification_codes: 0,
                signup_link_tokens: 0,
                user_invitations: 0,
            },
        });

        configureIdentityPii({
            port: vault.port,
            strictTokenOnly: true,
            autoBackfillOnBoot: false,
        });

        // Logins, lookups, outbound sends, and authenticator display all succeed in Stage 3
        const stage3Login = await loginService({
            email: 'Bob.Mixed@Legacy.Example.com',
            password: PASSWORD,
            ...createDeviceMaterial('stage3-bob'),
        });
        expect(stage3Login.mfaRequired).toBe(false);
        expect(stage3Login.userId).toBe(String(bobMixed!.id));

        const conflictSurvivorLogin = await loginService({
            email: 'CONFLICT@EXAMPLE.COM',
            password: PASSWORD,
            ...createDeviceMaterial('stage3-conflict-survivor'),
        });
        expect(conflictSurvivorLogin.mfaRequired).toBe(false);
        expect(conflictSurvivorLogin.userId).toBe(String(conflictLower!.id));

        sendEmail.mockClear();
        await issueSignupLink(legacySignup1!.id);
        expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
            to: 'signup.one@legacy.example.com',
            template: 'signup-link',
        }));

        sendEmail.mockClear();
        await issuePasswordResetLink(legacyReset1!.id);
        expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
            to: 'alice@legacy.example.com',
            template: 'password-reset',
        }));

        // Manually inject a raw plaintext email in SQL and verify strictTokenOnly refuses to read it
        // WITHOUT leaking any part of the address in the thrown error!
        const injectedPlaintext = 'leaked.executive@secret-domain.example';
        await db.execute(
            sql`UPDATE spfn_auth.users SET email = ${injectedPlaintext} WHERE id = ${carolWithPhone!.id}`,
        );

        const corruptedRow = await usersRepository.findByIdOnPrimary(carolWithPhone!.id);
        let strictErr: unknown;
        try
        {
            await resolveStoredEmailPlaintext(corruptedRow!.email);
        }
        catch (error)
        {
            strictErr = error;
        }
        expect(strictErr).toBeInstanceOf(PlaintextEmailDisallowedError);
        expect((strictErr as Error).message).not.toContain('leaked.executive');
        expect((strictErr as Error).message).not.toContain('secret-domain');
        expect((strictErr as Error).stack ?? '').not.toContain(injectedPlaintext);

        // Restore clean state so subsequent tests start cleanly
        await db.delete(authMetadata);
    });

    it('prevents Stage 1 rolling-upgrade cancelAccountDeletionService lockout, prevents Stage 2 purged-account resurrection / orphan subjects, and enforces Stage 3 strictTokenOnly across all read surfaces', async () =>
    {
        const db = getTestDb();
        const userRole = (await getRoleByName('user'))!;
        const adminRole = (await getRoleByName('admin'))!;
        const superadminRole = (await getRoleByName('superadmin'))!;
        const hashedPassword = await hashPassword(PASSWORD);
        const futureExpiry = new Date(Date.now() + 3_600_000);

        // ====================================================================
        // 1. Stage 1 rolling-upgrade: legacy plaintext verification_codes row
        //    (target_lookup_digest IS NULL) verified under Stage 1 (ed1:<hex> JWT)
        //    can cancel pending account deletion without lockout, and ed1:<hex>
        //    token confusion on email input is rejected!
        // ====================================================================
        const [pendingLegacyUser] = await db.insert(users).values({
            email: 'Rolling.Cancel@Legacy.Example.com',
            passwordHash: hashedPassword,
            roleId: userRole.id,
            emailVerifiedAt: new Date(),
            passwordChangeRequired: false,
            status: 'active',
        }).returning();
        await requestAccountDeletionService(pendingLegacyUser!.id, { requestedBy: 'admin' });

        // Pre-Stage-1 legacy code row with target_lookup_digest = null
        await db.insert(verificationCodes).values({
            target: 'rolling.cancel@legacy.example.com',
            targetType: 'email',
            code: '424242',
            purpose: 'account_deletion',
            expiresAt: futureExpiry,
            attempts: 0,
        });

        const vault = createTestVaultPort();
        configureIdentityPii({
            port: vault.port,
            strictTokenOnly: false,
            autoBackfillOnBoot: false,
        });

        const stage1Verified = await verifyCodeService({
            target: 'Rolling.Cancel@Legacy.Example.com',
            targetType: 'email',
            code: '424242',
            purpose: 'account_deletion',
        });

        // Token confusion attempt: passing ed1:<hex> as email in Stage 1 MUST fail!
        const rollingDigest = await vault.port.lookupDigestForAuthEmail('rolling.cancel@legacy.example.com');
        await expect(cancelAccountDeletionService({
            email: formatDigestTarget(rollingDigest),
            verificationToken: stage1Verified.verificationToken,
        })).rejects.toBeInstanceOf(VerificationTokenTargetMismatchError);
        expect((await usersRepository.findByIdOnPrimary(pendingLegacyUser!.id))!.deletion).toBe('pending');

        // Legitimate rolling-upgrade cancel succeeds and spends the legacy code row!
        const recovered = await cancelAccountDeletionService({
            email: 'Rolling.Cancel@Legacy.Example.com',
            verificationToken: stage1Verified.verificationToken,
        });
        expect(recovered.userId).toBe(String(pendingLegacyUser!.id));
        expect((await usersRepository.findByIdOnPrimary(pendingLegacyUser!.id))!.deletion).toBeNull();

        // ====================================================================
        // 2. Anonymize purge cleans password_reset_tokens, AND Stage 2 backfill
        //    NEVER resurrects purged accounts' historical child rows or leaves
        //    orphan custody subjects on stale/deleted rows!
        // ====================================================================
        configureDeletion({ purgeStrategy: 'anonymize', gracePeriodDays: 30 });
        const [toPurge] = await db.insert(users).values({
            email: 'purged.before.stage2@legacy.example.com',
            passwordHash: hashedPassword,
            roleId: userRole.id,
            emailVerifiedAt: new Date(),
            passwordChangeRequired: false,
            status: 'active',
        }).returning();
        await db.insert(passwordResetTokens).values({
            userId: toPurge!.id,
            email: 'purged.before.stage2@legacy.example.com',
            expiresAt: futureExpiry,
        });
        await requestAccountDeletionService(toPurge!.id, { requestedBy: 'admin' });
        await purgeUserService(toPurge!.id);
        expect(await db.select().from(passwordResetTokens).where(eq(passwordResetTokens.userId, toPurge!.id))).toHaveLength(0);

        // Also seed a legacy pre-#523 anonymized tombstone that still had historical child rows
        const [legacyTombstone] = await db.insert(users).values({
            email: 'deleted-00000000-0000-4000-8000-000000000777@deleted.invalid',
            passwordHash: null,
            roleId: userRole.id,
            status: 'active',
            deletion: 'deleted',
            deletedAt: new Date(),
            deletedBy: 'system:auth.deletion.purge',
        }).returning();
        await db.insert(passwordResetTokens).values({
            userId: legacyTombstone!.id,
            email: 'ghost.resurrected@legacy.example.com',
            expiresAt: futureExpiry,
        });
        await db.insert(userSocialAccounts).values({
            userId: legacyTombstone!.id,
            provider: 'google',
            providerUserId: 'ghost-google-1',
            providerEmail: 'ghost.social@legacy.example.com',
        });

        const backfillRes = await backfillIdentityPiiEmails({ batchSize: 2, force: true });
        expect(backfillRes.completed).toBe(true);

        const tombstoneAfter = await usersRepository.findByIdOnPrimary(legacyTombstone!.id);
        expect(tombstoneAfter!.email).toBeNull();
        expect(tombstoneAfter!.emailSubjectId).toBeNull();
        expect(await db.select().from(passwordResetTokens).where(eq(passwordResetTokens.userId, legacyTombstone!.id))).toHaveLength(0);
        expect(await db.select().from(userSocialAccounts).where(eq(userSocialAccounts.userId, legacyTombstone!.id))).toHaveLength(0);

        // Verify ZERO vault entries hold the purged/tombstone addresses!
        for (const entry of vault.byToken.values())
        {
            const opened = await vault.port.openAccountEmailForSend(entry.token);
            expect(opened).not.toContain('ghost.');
            expect(opened).not.toContain('purged.before.stage2');
        }

        // ====================================================================
        // 3. Stage 3 strictTokenOnly: true refuses raw plaintext across ALL
        //    previously gated read paths (role policy, passkey, TOTP, signup-link,
        //    password-reset) without quoting the email!
        // ====================================================================
        process.env.SPFN_AUTH_PASSKEY_RP_ID = 'localhost';
        process.env.SPFN_AUTH_PASSKEY_ORIGINS = 'http://localhost:3000';
        process.env.SPFN_AUTH_TOKEN_ENCRYPTION_KEYS = `active:${Buffer.alloc(32, 9).toString('base64')}`;
        process.env.SPFN_AUTH_ROLE_EMAIL_DOMAINS = 'superadmin=corp.example.com;admin=corp.example.com';

        configureIdentityPii({
            port: vault.port,
            strictTokenOnly: true,
            autoBackfillOnBoot: false,
        });

        await usersRepository.create({
            email: 'root@corp.example.com',
            passwordHash: hashedPassword as never,
            roleId: superadminRole.id,
            emailVerifiedAt: new Date(),
            passwordChangeRequired: false,
            status: 'active',
        });
        const stage3Admin = await usersRepository.create({
            email: 'strict.admin@corp.example.com',
            passwordHash: hashedPassword as never,
            roleId: adminRole.id,
            emailVerifiedAt: new Date(),
            passwordChangeRequired: false,
            status: 'active',
        });
        const stage3Dev = createDeviceMaterial('stage3-strict-dev');
        await loginService({
            email: 'strict.admin@corp.example.com',
            password: PASSWORD,
            ...stage3Dev,
        });
        const stage3Cred: PrincipalCredential = { kind: 'deviceKey', keyId: stage3Dev.keyId };

        // Inject raw plaintext onto users.email, signup_link_tokens.email, and password_reset_tokens.email
        const secretInjected = 'injected.secret@corp.example.com';
        await db.execute(sql`UPDATE spfn_auth.users SET email = ${secretInjected} WHERE id = ${stage3Admin.id}`);
        await db.insert(signupLinkTokens).values({
            email: secretInjected,
            tokenHash: hashCredential('raw-signup-token'),
            expiresAt: futureExpiry,
        });
        await db.insert(passwordResetTokens).values([
            {
                userId: stage3Admin.id,
                email: secretInjected,
                tokenHash: hashCredential('raw-reset-link-token'),
                expiresAt: futureExpiry,
            },
            {
                userId: stage3Admin.id,
                email: secretInjected,
                tokenHash: hashCredential('raw-reset-consumed-token'),
                consumedAt: new Date(),
                setupSecretHash: hashCredential('raw-reset-setup-secret'),
                setupExpiresAt: futureExpiry,
                expiresAt: futureExpiry,
            },
        ]);

        const corruptedAdminWithRole = (await usersRepository.findByIdWithRoleOnPrimary(stage3Admin.id))!;

        for (const action of [
            () => resolveRoleInForce(corruptedAdminWithRole),
            () => listRoleEmailDomainViolations(),
            () => updateUserService(stage3Admin.id, { roleId: adminRole.id }),
            () => startPasskeyEnrollmentService({ userId: stage3Admin.id, credential: stage3Cred }),
            () => startTotpEnrolmentService(stage3Admin.id, stage3Cred),
            () => confirmSignupLinkService({ token: 'raw-signup-token' }),
            () => confirmPasswordResetService({ token: 'raw-reset-link-token' }),
            () => completePasswordResetService({
                setupSecret: 'raw-reset-setup-secret',
                password: 'NewStrictPassword789!',
                ...createDeviceMaterial('stage3-strict-reset'),
            }),
        ])
        {
            let err: unknown;
            try
            {
                await action();
            }
            catch (caught)
            {
                err = caught;
            }
            expect(err).toBeInstanceOf(PlaintextEmailDisallowedError);
            expect((err as Error).message).not.toContain('injected.secret');
            expect((err as Error).message).not.toContain('corp.example.com');
        }

        await db.delete(authMetadata);
    });

    it('replays all @spfn/auth migrations + privileges.json across two NOSUPERUSER roles (role_a -> role_b 2x) and executes app role CRUD/sequences with 0 42501 errors', async (ctx) =>
    {
        function runsInCi(env: NodeJS.ProcessEnv = process.env): boolean
        {
            const value = env.CI?.trim().toLowerCase();

            return value !== undefined && value !== '' && value !== 'false' && value !== '0';
        }

        const referenceUrl = new URL(
            process.env.TEST_DATABASE_URL || 'postgresql://authtest:authtest123@localhost:5432/spfn_auth_test',
        );
        const host = referenceUrl.hostname || 'localhost';
        const port = referenceUrl.port || '5432';

        const candidateSuperuserUrls: string[] = [];
        const explicitSuperUrl = process.env.TEST_SUPERUSER_DATABASE_URL?.trim();
        if (explicitSuperUrl)
        {
            candidateSuperuserUrls.push(explicitSuperUrl);
        }
        candidateSuperuserUrls.push(`postgresql://postgres@${host}:${port}/postgres`);
        try
        {
            const osUser = os.userInfo().username;
            if (osUser && osUser !== 'postgres')
            {
                candidateSuperuserUrls.push(`postgresql://${encodeURIComponent(osUser)}@${host}:${port}/postgres`);
            }
        }
        catch
        {
            // Ignore os.userInfo() failure in restricted container environments
        }
        if (process.env.TEST_DATABASE_URL)
        {
            const fromTestUrl = new URL(process.env.TEST_DATABASE_URL);
            fromTestUrl.pathname = '/postgres';
            candidateSuperuserUrls.push(fromTestUrl.toString());
        }

        let superSql: ReturnType<typeof postgres> | null = null;
        let superBaseUrl: URL | null = null;
        for (const candidateUrl of [...new Set(candidateSuperuserUrls)])
        {
            const probe = postgres(candidateUrl, {
                max: 1,
                connect_timeout: 3,
                connection: { client_min_messages: 'warning' },
            });
            try
            {
                const [row] = await probe<{ is_super: boolean }[]>`
                    SELECT rolsuper AS is_super FROM pg_roles WHERE rolname = session_user
                `;
                if (row?.is_super === true)
                {
                    superSql = probe;
                    superBaseUrl = new URL(candidateUrl);
                    break;
                }
            }
            catch
            {
                // Probe next candidate
            }
            await probe.end().catch(() => 
            {});
        }

        if (!superSql || !superBaseUrl)
        {
            if (runsInCi())
            {
                throw new Error(
                    `No PostgreSQL superuser connection reachable on ${host}:${port}/postgres in CI for NOSUPERUSER 2-role replay test`,
                );
            }
            ctx.skip();

            return;
        }

        const suffix = randomBytes(4).toString('hex');
        const tempDbName = `spfn_auth_523_nosuper_${suffix}`;
        const ownerGroup = `spfn_auth_523_grp_${suffix}`;
        const roleA = `spfn_auth_523_role_a_${suffix}`;
        const roleB = `spfn_auth_523_role_b_${suffix}`;
        const appRole = `spfn_auth_523_app_${suffix}`;

        function roleUrl(roleName: string): string
        {
            const parsed = new URL(superBaseUrl!.toString());
            parsed.username = roleName;
            parsed.password = 'nosuper_pass_523';
            parsed.pathname = `/${tempDbName}`;

            return parsed.toString();
        }

        async function runMigrationsAndGrantsAs(ownerRole: string, replayLatestMigrationIdempotently = false)
        {
            const client = postgres(roleUrl(ownerRole), {
                max: 1,
                connection: { client_min_messages: 'warning' },
            });
            const ownerDb = drizzle({ client });
            const journalTable = functionMigrationsTable('@spfn/auth');
            const piiMigration = authMigrationContaining('email_lookup_digest');

            try
            {
                const [{ is_super: isSuper }] = await client<{ is_super: boolean }[]>`
                    SELECT rolsuper AS is_super FROM pg_roles WHERE rolname = session_user
                `;
                expect(isSuper).toBe(false);

                const allEntries = authMigrations();
                await ownerDb.transaction(async (tx) =>
                {
                    await tx.execute(sql`CREATE SCHEMA IF NOT EXISTS drizzle`);
                    await tx.execute(sql.raw(`
                        CREATE TABLE IF NOT EXISTS "drizzle"."${journalTable}" (
                            id SERIAL PRIMARY KEY,
                            hash text NOT NULL,
                            created_at bigint
                        )
                    `));

                    const [pendingTarget] = await pendingFunctionMigrations(tx, [
                        { packageName: '@spfn/auth', entries: allEntries },
                    ]);

                    for (const migration of pendingTarget!.entries)
                    {
                        for (const statement of migration.statements)
                        {
                            await tx.execute(sql.raw(statement));
                        }
                        await tx.execute(sql.raw(
                            `INSERT INTO "drizzle"."${journalTable}" ("hash", "created_at") VALUES ('${migration.hash}', ${migration.millis})`,
                        ));
                    }

                    if (replayLatestMigrationIdempotently)
                    {
                        for (const statement of piiMigration.statements)
                        {
                            await tx.execute(sql.raw(statement));
                        }
                    }
                });

                const manifestDecl = readMigrationsAppPrivileges(MIGRATIONS_FOLDER);
                expect(manifestDecl.kind).toBe('manifest');
                const tables: readonly AppTablePrivileges[] = manifestDecl.kind === 'manifest'
                    ? manifestDecl.manifest.tables
                    : [];
                const defaults = manifestDecl.kind === 'manifest'
                    ? manifestDecl.manifest.default
                    : DEFAULT_APP_PRIVILEGES;

                const grantResult = await applyAppPrivileges(
                    ownerDb,
                    {
                        schemas: ['spfn_auth', 'drizzle'],
                        tables,
                        defaults,
                    },
                    { app: appRole },
                );
                expect(grantResult.applied).toBe(true);
                expect(grantResult.plan.blocked).toBe(false);

                return grantResult;
            }
            finally
            {
                await client.end();
            }
        }

        try
        {
            await superSql.unsafe(`CREATE ROLE "${ownerGroup}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE`);
            await superSql.unsafe(`CREATE ROLE "${roleA}" LOGIN PASSWORD 'nosuper_pass_523' NOSUPERUSER NOCREATEDB NOCREATEROLE IN ROLE "${ownerGroup}"`);
            await superSql.unsafe(`CREATE ROLE "${roleB}" LOGIN PASSWORD 'nosuper_pass_523' NOSUPERUSER NOCREATEDB NOCREATEROLE IN ROLE "${ownerGroup}"`);
            await superSql.unsafe(`CREATE ROLE "${appRole}" LOGIN PASSWORD 'nosuper_pass_523' NOSUPERUSER NOCREATEDB NOCREATEROLE`);
            await superSql.unsafe(`ALTER ROLE "${roleA}" SET role = "${ownerGroup}"`);
            await superSql.unsafe(`ALTER ROLE "${roleB}" SET role = "${ownerGroup}"`);
            await superSql.unsafe(`CREATE DATABASE "${tempDbName}" OWNER "${ownerGroup}"`);
            await superSql.unsafe(`GRANT CONNECT, CREATE ON DATABASE "${tempDbName}" TO "${ownerGroup}"`);
            await superSql.unsafe(`GRANT CONNECT ON DATABASE "${tempDbName}" TO "${appRole}"`);

            // 1. Initial migration + privileges apply as NOSUPERUSER role_a
            const firstRun = await runMigrationsAndGrantsAs(roleA, false);
            expect(firstRun.plan.statements.length).toBeGreaterThan(0);

            // 2. Replay 2x as NOSUPERUSER role_b (including direct idempotent replay of the #523 migration) — zero 42501 errors and 0 drift statements!
            const replay1 = await runMigrationsAndGrantsAs(roleB, true);
            expect(replay1.plan.statements).toEqual([]);

            const replay2 = await runMigrationsAndGrantsAs(roleB, true);
            expect(replay2.plan.statements).toEqual([]);

            // 3. Connect as NOSUPERUSER appRole and verify full CRUD + sequences across new PII columns & indexes
            const appClient = postgres(roleUrl(appRole), {
                max: 1,
                connection: { client_min_messages: 'warning' },
            });
            try
            {
                const [{ is_super: appIsSuper }] = await appClient<{ is_super: boolean }[]>`
                    SELECT rolsuper AS is_super FROM pg_roles WHERE rolname = current_user
                `;
                expect(appIsSuper).toBe(false);

                const digest = randomBytes(32);
                const token = `val_e_${randomCrockford26()}`;

                const [insertedRole] = await appClient<{ id: number }[]>`
                    INSERT INTO spfn_auth.roles (name, display_name, priority, is_system, is_active)
                    VALUES ('user', 'User', 10, true, true)
                    RETURNING id
                `;

                const [insertedUser] = await appClient<{ id: number }[]>`
                    INSERT INTO spfn_auth.users (email, email_lookup_digest, email_subject_id, role_id, status)
                    VALUES (${token}, ${digest}, 'sub_nosuper_1', ${insertedRole!.id}, 'active')
                    RETURNING id
                `;
                expect(Number(insertedUser!.id)).toBeGreaterThan(0);

                await appClient`
                    INSERT INTO spfn_auth.verification_codes (target, target_type, target_lookup_digest, target_subject_id, code, purpose, expires_at)
                    VALUES (${token}, 'email', ${digest}, 'sub_code_1', '123456', 'registration', now() + interval '5 minutes')
                `;
                await appClient`
                    INSERT INTO spfn_auth.signup_link_tokens (email, email_lookup_digest, email_subject_id, expires_at)
                    VALUES (${token}, ${digest}, 'sub_signup_1', now() + interval '30 minutes')
                `;
                await appClient`
                    INSERT INTO spfn_auth.user_invitations (email, email_lookup_digest, email_subject_id, token_hash, role_id, invited_by_id, status, expires_at)
                    VALUES (${token}, ${digest}, 'sub_invite_1', 'th_1', ${insertedRole!.id}, ${insertedUser!.id}, 'pending', now() + interval '7 days')
                `;
                await appClient`
                    INSERT INTO spfn_auth.account_exists_notices (target, sent_at)
                    VALUES (${`ed1:${digest.toString('hex')}`}, now())
                `;
                await appClient`
                    INSERT INTO spfn_auth.auth_metadata (key, value)
                    VALUES (${IDENTITY_PII_EMAIL_BACKFILL_METADATA_KEY}, 'done')
                `;

                const selected = await appClient<{ id: number }[]>`
                    SELECT id FROM spfn_auth.users WHERE email_lookup_digest = ${digest}
                `;
                expect(selected).toHaveLength(1);

                // Verify least privilege: appRole CANNOT create tables in spfn_auth (42501)
                let ddlErrorCode: string | undefined;
                try
                {
                    await appClient.unsafe('CREATE TABLE spfn_auth.rogue_table (id int)');
                }
                catch (err)
                {
                    ddlErrorCode = (err as { code?: string }).code;
                }
                expect(ddlErrorCode).toBe('42501');
            }
            finally
            {
                await appClient.end();
            }
        }
        finally
        {
            await superSql.unsafe(`DROP DATABASE IF EXISTS "${tempDbName}" WITH (FORCE)`);
            await superSql.unsafe(`DROP ROLE IF EXISTS "${appRole}"`);
            await superSql.unsafe(`DROP ROLE IF EXISTS "${roleA}"`);
            await superSql.unsafe(`DROP ROLE IF EXISTS "${roleB}"`);
            await superSql.unsafe(`DROP ROLE IF EXISTS "${ownerGroup}"`);
            await superSql.end();
        }
    });
});
