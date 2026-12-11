/**
 * @spfn/auth × IdentityPiiPort Custody - Real PostgreSQL 16 End-to-End Integration Tests (#523)
 *
 * Verifies zero-dependency `IdentityPiiPort` compatibility on PostgreSQL 16:
 * - When `SPFN_CUSTODY_PACKAGE_ROOT` is set: loads the external built `@spfn/custody`
 *   artifacts (`dist/index.js`, `dist/auth/index.js`, `dist/kms/index.js`) and applies
 *   `0000_custody_core.sql` + `0001_custody_compliance.sql`.
 * - When `SPFN_CUSTODY_PACKAGE_ROOT` is unset (e.g. standalone `@spfn/auth` CI): runs
 *   the identical 11 integration tests against an in-test PostgreSQL-backed reference
 *   `spfn_custody` harness (`subject_values`, `search_digests`, `access_records`,
 *   AES-256-GCM, HMAC-SHA256 lookup digests, `pg_advisory_xact_lock`, `retention_until`,
 *   and HMAC-chained `verifyAccessRecords()` joining `@spfn/core/db` transactions).
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import jwt from 'jsonwebtoken';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';

// Unify @spfn/core/db, @spfn/core/errors, and drizzle-orm module singletons across
// this workspace and the external @spfn/custody dist artifacts so AsyncLocalStorage
// transaction contexts (`runInTransaction`) and typed errors are shared 1:1.
vi.mock('@spfn/core/db', async () => await vi.importActual('@spfn/core/db'));
vi.mock('@spfn/core/errors', async () => await vi.importActual('@spfn/core/errors'));
vi.mock('drizzle-orm', async () => await vi.importActual('drizzle-orm'));
vi.mock('drizzle-orm/pg-core', async () => await vi.importActual('drizzle-orm/pg-core'));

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

const { boss, bossState } = vi.hoisted(() => ({
    boss: { send: vi.fn() },
    bossState: { present: true },
}));

vi.mock('@spfn/core/job', async (importOriginal) =>
{
    const actual = await importOriginal<typeof import('@spfn/core/job')>();

    return {
        ...actual,
        getBoss: () => (bossState.present ? boss : null),
    };
});

import {
    AccountAlreadyExistsError,
    InvalidCredentialsError,
    InvalidVerificationTokenError,
    InvitationNoLongerValidError,
    RoleEmailDomainNotAllowedError,
    VerificationTokenPurposeMismatchError,
    VerificationTokenTargetMismatchError,
} from '@spfn/auth/errors';
import { ConflictError, NotFoundError, ValidationError } from '@spfn/core/errors';
import { BaseRepository, getTransactionContext, onAfterCommit, runInTransaction } from '@spfn/core/db';
import { clearTables, getTestDb, isDatabaseAvailable, setupTestDb, teardownTestDb } from '../helpers/db';
import {
    accountExistsNotices,
    mfaChallenges,
    passwordResetTokens,
    signupLinkTokens,
    userInvitations,
    users,
    userSocialAccounts,
    verificationCodes,
} from '@/server/entities';
import { hashPassword } from '@/server/helpers/password';
import { generateKeyPair } from '@/server/lib/crypto';
import { __resetChannelsForTests, configureChannels } from '@/server/lib/channels-config';
import { configureDeletion, __resetDeletionForTests } from '@/server/lib/deletion-config';
import { resetLinkMailFallbackWarning } from '@/server/lib/link-mail-delivery';
import { kakaoProvider, registerOAuthProvider, type NormalizedIdentity, type OAuthProvider } from '@/server/lib/oauth';
import { configurePasswordRule, resetPasswordRuleForTests } from '@/server/lib/password-rule';
import { configureSignIn, resetSignInGuardForTests } from '@/server/lib/sign-in-guard';
import { decodeBase32, hotp, totpStep } from '@/server/lib/totp';
import { isUniqueViolation } from '@/server/lib/unique-violation';
import { linkMailJob, type LinkMailPayload } from '@/server/jobs/link-mail';
import { ensureAdminExists } from '@/server/setup';
import {
    acceptInvitation,
    assertRoleEmailDomainPolicy,
    authRegisterEvent,
    cancelAccountDeletionService,
    cancelInvitation,
    completePasswordResetService,
    completeSignupService,
    configureAuth,
    configureIdentityPii,
    confirmPasswordResetService,
    confirmSignupLinkService,
    confirmTotpEnrolmentService,
    createInvitation,
    deleteInvitation,
    demoteRoleEmailDomainViolations,
    formatDigestTarget,
    getRoleByName,
    initializeAuth,
    isEmailPiiToken,
    listRoleEmailDomainViolations,
    loginService,
    oauthCallbackService,
    oauthLinkCallbackService,
    oauthNativeService,
    oauthStartService,
    purgeUserService,
    registerService,
    requestAccountDeletionService,
    requestPasswordResetService,
    requestSignupLinkService,
    resendInvitation,
    resetIdentityPiiConfig,
    resolveRoleInForce,
    sendVerificationCodeService,
    startOAuthLinkService,
    startPasskeyEnrollmentService,
    startTotpEnrolmentService,
    updateUserService,
    usersRepository,
    verifyCodeService,
    verifyIdentityPiiZeroPlaintext,
    type IdentityPiiPort,
    type PrincipalCredential,
} from '@/server';
import { issuePasswordResetLink, issueSignupLink } from '@/server/services/link-mail.service';

linkMailJob.send = (async (payload: LinkMailPayload) =>
    await boss.send(linkMailJob.name, payload)) as typeof linkMailJob.send;

// ============================================================================
// External @spfn/custody@0.1.0 artifact contract & loader
// ============================================================================

interface CustodyAccessor
{
    actorId?: string | null;
    userId?: number | string | null;
    sessionKeyId?: string | null;
    address?: string | null;
}

/** Exact contract from `@spfn/custody/dist/auth/index.d.ts` */
interface CustodyIdentityPiiPort
{
    formatUserActorId(userId: number | string): string;
    parseUserActorId(actorId: string | null | undefined): string | null;
    lookupDigestForAuthEmail(email: string): Promise<Buffer>;
    protectAccountEmail(input: {
        email: string;
        subjectId?: string;
        accessor?: CustodyAccessor;
        retentionUntil?: Date | string | null;
    }): Promise<{
        subjectId: string;
        emailToken: string;
        lookupDigest: Buffer;
    }>;
    openAccountEmailForSend(
        emailToken: string,
        options?: {
            recordSend?: boolean;
            accessor?: CustodyAccessor;
            reason?: string;
        },
    ): Promise<string | null>;
    destroyAccountSubject(
        subjectId: string,
        accessor?: CustodyAccessor,
        options?: { reason?: string },
    ): Promise<{ destructionRecordId: number; destroyedTokens: string[] }>;
}

interface CustodyCoreModule
{
    defineCustodyPolicy(input: { cellId: string }): unknown;
    configureCustody(input: {
        policy: unknown;
        kms: unknown;
        auditSink?: (event: unknown) => void;
    }): void;
    resetCustodyForTests(): void;
    verifyAccessRecords(options?: { limit?: number }): Promise<{
        checkedCount: number;
        valid: boolean;
        tamperedIds: number[];
        checkedAt: Date;
    }>;
}

interface CustodyAuthModule
{
    createCustodyAuthAdapter(options?: { defaultAccessor?: CustodyAccessor }): CustodyIdentityPiiPort;
}

interface CustodyKmsModule
{
    createMemoryKmsProviderForTest(options?: { masterSeed?: string | Buffer }): unknown;
}

const EXTERNAL_CUSTODY_ROOT = process.env.SPFN_CUSTODY_PACKAGE_ROOT?.trim() || null;

const dbAvailable = await isDatabaseAvailable();

const CROCKFORD_32 = '0123456789abcdefghjkmnpqrstvwxyz';

function randomCrockford26(): string
{
    const bytes = randomBytes(26);
    let out = '';
    for (let i = 0; i < 26; i += 1)
    {
        out += CROCKFORD_32[bytes[i]! & 31];
    }

    return out;
}

function toBuffer(value: Buffer | Uint8Array): Buffer
{
    return Buffer.isBuffer(value) ? value : Buffer.from(value);
}

function advisoryKeysForLabel(label: string): readonly [number, number]
{
    const hash = createHash('sha256').update(label).digest();

    return [hash.readInt32BE(0), hash.readInt32BE(4)];
}

class ReferenceCustodyDb extends BaseRepository
{
    get conn()
    {
        return this.db;
    }
}

function createReferencePostgresCustodyHarness(): {
    core: CustodyCoreModule;
    auth: CustodyAuthModule;
    kms: CustodyKmsModule;
    applySchema: () => Promise<void>;
    truncateTables: () => Promise<void>;
}
{
    const repo = new ReferenceCustodyDb();
    let activeState: {
        cellId: string;
        encKey: Buffer;
        lookupKey: Buffer;
        macKey: Buffer;
        auditSink?: (event: unknown) => void;
    } | null = null;

    function requireState()
    {
        if (!activeState)
        {
            throw new Error('Custody is not configured');
        }

        return activeState;
    }

    function computeRecordMac(
        macKey: Buffer,
        params: {
            id: number;
            prevMac: Buffer;
            operation: string;
            subjectId: string;
            token: string | null;
            actorId: string | null;
            reason: string | null;
            epochMs: string;
        },
    ): Buffer
    {
        return createHmac('sha256', macKey)
            .update(String(params.id))
            .update('\0')
            .update(params.prevMac)
            .update('\0')
            .update(params.operation)
            .update('\0')
            .update(params.subjectId)
            .update('\0')
            .update(params.token ?? '')
            .update('\0')
            .update(params.actorId ?? '')
            .update('\0')
            .update(params.reason ?? '')
            .update('\0')
            .update(params.epochMs)
            .digest();
    }

    async function appendAccessRecord(params: {
        operation: 'protect' | 'send' | 'destroy';
        subjectId: string;
        token: string | null;
        actorId: string | null;
        reason: string | null;
    }): Promise<number>
    {
        const state = requireState();
        const [chainK1, chainK2] = advisoryKeysForLabel(`custody:access-chain:${state.cellId}`);
        await repo.conn.execute(sql`SELECT pg_advisory_xact_lock(${chainK1}::int4, ${chainK2}::int4)`);

        const [prev] = await repo.conn.execute<{ record_mac: Buffer | Uint8Array }>(
            sql`SELECT record_mac FROM spfn_custody.access_records ORDER BY id DESC LIMIT 1`,
        );
        const prevMac = prev ? toBuffer(prev.record_mac) : Buffer.alloc(32, 0);
        const zeroMac = Buffer.alloc(32, 0);

        const [inserted] = await repo.conn.execute<{ id: string; epoch_ms: string }>(sql`
            INSERT INTO spfn_custody.access_records (
                operation, subject_id, token, actor_id, reason, prev_mac, record_mac
            )
            VALUES (
                ${params.operation},
                ${params.subjectId},
                ${params.token},
                ${params.actorId},
                ${params.reason},
                ${prevMac},
                ${zeroMac}
            )
            RETURNING id::text AS id, (extract(epoch FROM created_at) * 1000)::bigint::text AS epoch_ms
        `);
        const recordId = Number(inserted!.id);
        const recordMac = computeRecordMac(state.macKey, {
            id: recordId,
            prevMac,
            operation: params.operation,
            subjectId: params.subjectId,
            token: params.token,
            actorId: params.actorId,
            reason: params.reason,
            epochMs: inserted!.epoch_ms,
        });

        await repo.conn.execute(sql`
            UPDATE spfn_custody.access_records
            SET record_mac = ${recordMac}
            WHERE id = ${recordId}
        `);

        return recordId;
    }

    function emitAudit(hadOuterTx: boolean, event: Record<string, unknown>): void
    {
        const sink = activeState?.auditSink;
        if (!sink)
        {
            return;
        }
        if (hadOuterTx)
        {
            onAfterCommit(() => sink(event));
        }
        else
        {
            sink(event);
        }
    }

    const core: CustodyCoreModule = {
        defineCustodyPolicy: input => ({ cellId: input.cellId }),
        configureCustody: (input) =>
        {
            const cellId = (input.policy as { cellId?: string })?.cellId ?? 'default-cell';
            const seed = (input.kms as { seed?: Buffer })?.seed ?? Buffer.from('default-seed', 'utf8');
            activeState = {
                cellId,
                encKey: createHmac('sha256', seed).update(`enc:${cellId}`).digest(),
                lookupKey: createHmac('sha256', seed).update(`lookup:${cellId}`).digest(),
                macKey: createHmac('sha256', seed).update(`mac:${cellId}`).digest(),
                auditSink: input.auditSink,
            };
        },
        resetCustodyForTests: () =>
        {
            activeState = null;
        },
        verifyAccessRecords: async (options) =>
        {
            const state = requireState();
            const limitClause = options?.limit ? sql` LIMIT ${options.limit}` : sql``;
            const rows = await repo.conn.execute<{
                id: string;
                operation: string;
                subject_id: string;
                token: string | null;
                actor_id: string | null;
                reason: string | null;
                prev_mac: Buffer | Uint8Array;
                record_mac: Buffer | Uint8Array;
                epoch_ms: string;
            }>(sql`
                SELECT
                    id::text AS id,
                    operation,
                    subject_id,
                    token,
                    actor_id,
                    reason,
                    prev_mac,
                    record_mac,
                    (extract(epoch FROM created_at) * 1000)::bigint::text AS epoch_ms
                FROM spfn_custody.access_records
                ORDER BY id ASC${limitClause}
            `);

            const tamperedIds: number[] = [];
            let expectedPrev: Buffer = Buffer.alloc(32, 0);

            for (const row of rows)
            {
                const id = Number(row.id);
                const prevMac = toBuffer(row.prev_mac);
                const actualMac = toBuffer(row.record_mac);
                const recomputed = computeRecordMac(state.macKey, {
                    id,
                    prevMac,
                    operation: row.operation,
                    subjectId: row.subject_id,
                    token: row.token,
                    actorId: row.actor_id,
                    reason: row.reason,
                    epochMs: row.epoch_ms,
                });

                if (Buffer.compare(prevMac, expectedPrev) !== 0 || Buffer.compare(actualMac, recomputed) !== 0)
                {
                    tamperedIds.push(id);
                }
                expectedPrev = actualMac;
            }

            return {
                checkedCount: rows.length,
                valid: tamperedIds.length === 0,
                tamperedIds,
                checkedAt: new Date(),
            };
        },
    };

    const kms: CustodyKmsModule = {
        createMemoryKmsProviderForTest: options => ({
            seed: Buffer.isBuffer(options?.masterSeed)
                ? options.masterSeed
                : Buffer.from(String(options?.masterSeed ?? 'reference-kms-seed'), 'utf8'),
        }),
    };

    const auth: CustodyAuthModule = {
        createCustodyAuthAdapter: (adapterOptions) =>
        {
            const defaultActorId = adapterOptions?.defaultAccessor?.actorId ?? null;

            function normalizeCustodyEmail(raw: string): string
            {
                const normalized = raw.normalize('NFC').trim().toLowerCase();
                if (!/^[^\s@\u0000]+@[^\s@\u0000]+\.[^\s@\u0000]+$/.test(normalized))
                {
                    throw new ValidationError({ message: 'Invalid email address for custody' });
                }

                return normalized;
            }

            const adapter: CustodyIdentityPiiPort = {
                formatUserActorId: userId => `user:${String(userId)}`,
                parseUserActorId: actorId => (typeof actorId === 'string' && actorId.startsWith('user:') ? actorId.slice(5) : null),

                async lookupDigestForAuthEmail(email: string): Promise<Buffer>
                {
                    const state = requireState();
                    const normalized = normalizeCustodyEmail(email);

                    return createHmac('sha256', state.lookupKey).update(normalized).digest();
                },

                async protectAccountEmail(input)
                {
                    const state = requireState();
                    const normalized = normalizeCustodyEmail(input.email);
                    const lookupDigest = createHmac('sha256', state.lookupKey).update(normalized).digest();
                    const subjectId = input.subjectId ?? `sub_${randomCrockford26()}`;
                    const retentionUntilIso = input.retentionUntil == null
                        ? null
                        : (input.retentionUntil instanceof Date
                            ? input.retentionUntil.toISOString()
                            : new Date(input.retentionUntil).toISOString());
                    const actorId = input.accessor?.actorId ?? defaultActorId;
                    const hadOuterTx = getTransactionContext() !== undefined;

                    const outcome = await runInTransaction(async () =>
                    {
                        const [k1, k2] = advisoryKeysForLabel(`custody:subject:${subjectId}`);
                        await repo.conn.execute(sql`SELECT pg_advisory_xact_lock(${k1}::int4, ${k2}::int4)`);

                        const existingRows = await repo.conn.execute<{
                            token: string;
                            iv: Buffer | Uint8Array;
                            auth_tag: Buffer | Uint8Array;
                            ciphertext: Buffer | Uint8Array;
                        }>(sql`
                            SELECT token, iv, auth_tag, ciphertext
                            FROM spfn_custody.subject_values
                            WHERE subject_id = ${subjectId}
                              AND destroyed_at IS NULL
                              AND ciphertext IS NOT NULL
                              AND (retention_until IS NULL OR retention_until > now())
                        `);

                        for (const existing of existingRows)
                        {
                            const decipher = createDecipheriv('aes-256-gcm', state.encKey, toBuffer(existing.iv));
                            decipher.setAuthTag(toBuffer(existing.auth_tag));
                            const opened = Buffer.concat([
                                decipher.update(toBuffer(existing.ciphertext)),
                                decipher.final(),
                            ]).toString('utf8');
                            if (opened === normalized)
                            {
                                await appendAccessRecord({
                                    operation: 'protect',
                                    subjectId,
                                    token: existing.token,
                                    actorId,
                                    reason: null,
                                });

                                return { subjectId, emailToken: existing.token, lookupDigest };
                            }
                        }

                        const emailToken = `val_e_${randomCrockford26()}`;
                        const iv = randomBytes(12);
                        const cipher = createCipheriv('aes-256-gcm', state.encKey, iv);
                        const ciphertext = Buffer.concat([cipher.update(normalized, 'utf8'), cipher.final()]);
                        const authTag = cipher.getAuthTag();

                        await repo.conn.execute(sql`
                            INSERT INTO spfn_custody.subject_values (
                                subject_id, token, iv, auth_tag, ciphertext, retention_until
                            )
                            VALUES (
                                ${subjectId}, ${emailToken}, ${iv}, ${authTag}, ${ciphertext}, ${retentionUntilIso}::timestamptz
                            )
                        `);
                        await repo.conn.execute(sql`
                            INSERT INTO spfn_custody.search_digests (token, subject_id, digest)
                            VALUES (${emailToken}, ${subjectId}, ${lookupDigest})
                        `);
                        await appendAccessRecord({
                            operation: 'protect',
                            subjectId,
                            token: emailToken,
                            actorId,
                            reason: null,
                        });

                        return { subjectId, emailToken, lookupDigest };
                    }, { context: 'custody:ref-protect' });

                    emitAudit(hadOuterTx, { operation: 'protect', subjectId: outcome.subjectId, token: outcome.emailToken });

                    return outcome;
                },

                async openAccountEmailForSend(emailToken, options)
                {
                    const state = requireState();
                    const [row] = await repo.conn.execute<{
                        subject_id: string;
                        iv: Buffer | Uint8Array | null;
                        auth_tag: Buffer | Uint8Array | null;
                        ciphertext: Buffer | Uint8Array | null;
                    }>(sql`
                        SELECT subject_id, iv, auth_tag, ciphertext
                        FROM spfn_custody.subject_values
                        WHERE token = ${emailToken}
                          AND destroyed_at IS NULL
                          AND ciphertext IS NOT NULL
                          AND (retention_until IS NULL OR retention_until > now())
                        LIMIT 1
                    `);

                    if (!row || !row.ciphertext || !row.iv || !row.auth_tag)
                    {
                        return null;
                    }

                    const decipher = createDecipheriv('aes-256-gcm', state.encKey, toBuffer(row.iv));
                    decipher.setAuthTag(toBuffer(row.auth_tag));
                    const plaintext = Buffer.concat([
                        decipher.update(toBuffer(row.ciphertext)),
                        decipher.final(),
                    ]).toString('utf8');

                    if (options?.recordSend)
                    {
                        const hadOuterTx = getTransactionContext() !== undefined;
                        await runInTransaction(async () =>
                        {
                            await appendAccessRecord({
                                operation: 'send',
                                subjectId: row.subject_id,
                                token: emailToken,
                                actorId: options.accessor?.actorId ?? defaultActorId,
                                reason: options.reason ?? null,
                            });
                        }, { context: 'custody:ref-send' });
                        emitAudit(hadOuterTx, { operation: 'send', subjectId: row.subject_id, token: emailToken, reason: options.reason });
                    }

                    return plaintext;
                },

                async destroyAccountSubject(subjectId, accessor, options)
                {
                    requireState();
                    const hadOuterTx = getTransactionContext() !== undefined;

                    const outcome = await runInTransaction(async () =>
                    {
                        const [k1, k2] = advisoryKeysForLabel(`custody:subject:${subjectId}`);
                        await repo.conn.execute(sql`SELECT pg_advisory_xact_lock(${k1}::int4, ${k2}::int4)`);

                        const liveRows = await repo.conn.execute<{ token: string }>(sql`
                            SELECT token
                            FROM spfn_custody.subject_values
                            WHERE subject_id = ${subjectId}
                              AND destroyed_at IS NULL
                        `);
                        if (liveRows.length === 0)
                        {
                            throw new NotFoundError({ message: 'Custody subject not found', resource: 'Subject' });
                        }

                        const destroyedTokens = liveRows.map(r => r.token);
                        const destructionRecordId = await appendAccessRecord({
                            operation: 'destroy',
                            subjectId,
                            token: null,
                            actorId: accessor?.actorId ?? defaultActorId,
                            reason: options?.reason ?? null,
                        });

                        await repo.conn.execute(sql`
                            DELETE FROM spfn_custody.search_digests WHERE subject_id = ${subjectId}
                        `);
                        await repo.conn.execute(sql`
                            UPDATE spfn_custody.subject_values
                            SET ciphertext = NULL,
                                iv = NULL,
                                auth_tag = NULL,
                                destroyed_at = now(),
                                destruction_record_id = ${destructionRecordId}
                            WHERE subject_id = ${subjectId}
                              AND destroyed_at IS NULL
                        `);

                        return { destructionRecordId, destroyedTokens };
                    }, { context: 'custody:ref-destroy' });

                    emitAudit(hadOuterTx, { operation: 'destroy', subjectId, destructionRecordId: outcome.destructionRecordId });

                    return outcome;
                },
            };

            return Object.freeze(adapter);
        },
    };

    return {
        core,
        auth,
        kms,
        async applySchema()
        {
            const db = getTestDb();
            await db.execute(sql`CREATE SCHEMA IF NOT EXISTS spfn_custody`);
            await db.execute(sql`
                CREATE TABLE spfn_custody.subject_values (
                    id BIGSERIAL PRIMARY KEY,
                    subject_id TEXT NOT NULL,
                    token TEXT NOT NULL UNIQUE,
                    iv BYTEA,
                    auth_tag BYTEA,
                    ciphertext BYTEA,
                    retention_until TIMESTAMPTZ,
                    destroyed_at TIMESTAMPTZ,
                    destruction_record_id BIGINT,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
            `);
            await db.execute(sql`CREATE INDEX subject_values_subject_id_idx ON spfn_custody.subject_values (subject_id)`);
            await db.execute(sql`
                CREATE TABLE spfn_custody.search_digests (
                    id BIGSERIAL PRIMARY KEY,
                    token TEXT NOT NULL REFERENCES spfn_custody.subject_values(token) ON DELETE CASCADE,
                    subject_id TEXT NOT NULL,
                    digest BYTEA NOT NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
            `);
            await db.execute(sql`
                CREATE TABLE spfn_custody.access_records (
                    id BIGSERIAL PRIMARY KEY,
                    operation TEXT NOT NULL,
                    subject_id TEXT NOT NULL,
                    token TEXT,
                    actor_id TEXT,
                    reason TEXT,
                    prev_mac BYTEA NOT NULL,
                    record_mac BYTEA NOT NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
            `);
        },
        async truncateTables()
        {
            await getTestDb().execute(sql`TRUNCATE TABLE
                spfn_custody.search_digests,
                spfn_custody.subject_values,
                spfn_custody.access_records
                RESTART IDENTITY CASCADE`);
        },
    };
}

const PASSWORD = 'CustodyPassword123!';
const NEW_PASSWORD = 'UpdatedCustodyPassword456!';
const ACTIVE_KEY = `active:${Buffer.alloc(32, 9).toString('base64')}`;

function createDeviceMaterial(label = 'dev')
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

function deviceKeyCredential(keyId: string): PrincipalCredential
{
    return {
        kind: 'deviceKey',
        keyId,
    };
}

async function applySqlMigrationFile(filePath: string): Promise<void>
{
    const db = getTestDb();
    const raw = readFileSync(filePath, 'utf8');
    const statements = raw
        .split('--> statement-breakpoint')
        .map(stmt => stmt.trim())
        .filter(Boolean);

    for (const statement of statements)
    {
        await db.execute(sql.raw(statement));
    }
}

async function clearCustodyTables(): Promise<void>
{
    await getTestDb().execute(sql`TRUNCATE TABLE
        spfn_custody.search_digests,
        spfn_custody.subject_values,
        spfn_custody.access_records,
        spfn_custody.data_keys,
        spfn_custody.anomaly_reviews,
        spfn_custody.breach_incidents,
        spfn_custody.compliance_ledgers
        RESTART IDENTITY CASCADE`);
}

function extractTokenFromConfirmUrl(confirmUrl: string): string
{
    const parsed = new URL(confirmUrl, 'https://app.example.com');
    const token = parsed.searchParams.get('token');
    if (!token)
    {
        throw new Error(`Missing token query param in confirmUrl: ${confirmUrl}`);
    }

    return token;
}

describe.skipIf(!dbAvailable)(
    '@spfn/auth × IdentityPiiPort Custody PostgreSQL 16 integration (#523)',
    () =>
    {
        let custodyCore!: CustodyCoreModule;
        let custodyAuth!: CustodyAuthModule;
        let custodyKms!: CustodyKmsModule;
        let port!: IdentityPiiPort;
        let truncateActiveCustodyTables!: () => Promise<void>;

        const oauthIdentities = new Map<string, NormalizedIdentity>();

        function installKakaoStandIn(): void
        {
            const standIn: OAuthProvider = {
                id: 'kakao',
                isEnabled: () => true,
                pkce: 'S256',
                getAuthUrl: (state: string) => `https://kauth.custody523.example/authorize?state=${state}`,
                exchangeCodeForTokens: async (code: string) => ({
                    accessToken: `access-${code}`,
                    refreshToken: `refresh-${code}`,
                    expiresIn: 3600,
                    identity: oauthIdentities.get(code),
                }),
                getUserInfo: async () =>
                {
                    throw new Error('stand-in provides identity on exchangeCodeForTokens');
                },
                verifyNativeIdToken: async (idToken: string) =>
                {
                    const found = oauthIdentities.get(idToken);
                    if (!found)
                    {
                        throw new Error(`Unknown test idToken: ${idToken}`);
                    }

                    return { ...found };
                },
            };

            registerOAuthProvider(standIn);
        }

        async function drainQueuedLinkMail(): Promise<LinkMailPayload[]>
        {
            const payloads = boss.send.mock.calls.map(call => call[1] as LinkMailPayload);
            boss.send.mockClear();

            for (const payload of payloads)
            {
                await linkMailJob.run(payload);
            }

            return payloads;
        }

        beforeAll(async () =>
        {
            await setupTestDb();
            await getTestDb().execute(sql`DROP SCHEMA IF EXISTS spfn_custody CASCADE`);

            if (EXTERNAL_CUSTODY_ROOT)
            {
                const custodyDistDir = join(EXTERNAL_CUSTODY_ROOT, 'dist');
                const custodyMigrationsDir = join(EXTERNAL_CUSTODY_ROOT, 'migrations');
                const requiredArtifacts = [
                    join(custodyDistDir, 'index.js'),
                    join(custodyDistDir, 'auth', 'index.js'),
                    join(custodyDistDir, 'kms', 'index.js'),
                    join(custodyMigrationsDir, '0000_custody_core.sql'),
                    join(custodyMigrationsDir, '0001_custody_compliance.sql'),
                ];
                for (const artifactPath of requiredArtifacts)
                {
                    if (!existsSync(artifactPath))
                    {
                        throw new Error(`SPFN_CUSTODY_PACKAGE_ROOT is set (${EXTERNAL_CUSTODY_ROOT}) but missing artifact: ${artifactPath}`);
                    }
                }

                // Redirect @spfn/custody's own node_modules/@spfn/core resolution to this
                // workspace's @spfn/core singleton so runInTransaction AsyncLocalStorage is shared.
                const custodyRequire = createRequire(join(custodyDistDir, 'index.js'));
                const localCoreDb = await import('@spfn/core/db');
                const localCoreErrors = await import('@spfn/core/errors');
                vi.doMock(custodyRequire.resolve('@spfn/core/db'), () => localCoreDb);
                vi.doMock(custodyRequire.resolve('@spfn/core/errors'), () => localCoreErrors);

                custodyCore = await import(pathToFileURL(join(custodyDistDir, 'index.js')).href) as CustodyCoreModule;
                custodyAuth = await import(pathToFileURL(join(custodyDistDir, 'auth', 'index.js')).href) as CustodyAuthModule;
                custodyKms = await import(pathToFileURL(join(custodyDistDir, 'kms', 'index.js')).href) as CustodyKmsModule;

                await applySqlMigrationFile(join(custodyMigrationsDir, '0000_custody_core.sql'));
                await applySqlMigrationFile(join(custodyMigrationsDir, '0001_custody_compliance.sql'));
                truncateActiveCustodyTables = clearCustodyTables;
            }
            else
            {
                const referenceHarness = createReferencePostgresCustodyHarness();
                custodyCore = referenceHarness.core;
                custodyAuth = referenceHarness.auth;
                custodyKms = referenceHarness.kms;
                await referenceHarness.applySchema();
                truncateActiveCustodyTables = referenceHarness.truncateTables;
            }

            process.env.SPFN_AUTH_SESSION_SECRET = 'custody-integration-session-secret-min-32-chars!';
            process.env.SPFN_AUTH_VERIFICATION_TOKEN_SECRET = 'custody-integration-verification-secret-32-chars!';
            process.env.SPFN_AUTH_TOKEN_ENCRYPTION_KEYS = ACTIVE_KEY;
            process.env.SPFN_AUTH_PASSKEY_RP_ID = 'localhost';
            process.env.SPFN_AUTH_PASSKEY_ORIGINS = 'http://localhost:3000';
            process.env.SPFN_AUTH_MFA_ISSUER = 'SPFN Custody Test';
            process.env.SPFN_APP_URL = 'https://app.example.com';
        });

        afterAll(async () =>
        {
            resetIdentityPiiConfig();
            custodyCore?.resetCustodyForTests();
            registerOAuthProvider(kakaoProvider);
            __resetChannelsForTests();
            __resetDeletionForTests();
            resetPasswordRuleForTests();
            resetSignInGuardForTests();
            delete process.env.SPFN_AUTH_ADMIN_ACCOUNTS;
            delete process.env.SPFN_AUTH_ROLE_EMAIL_DOMAINS;
            delete process.env.SPFN_AUTH_TOKEN_ENCRYPTION_KEYS;
            delete process.env.SPFN_AUTH_PASSKEY_RP_ID;
            delete process.env.SPFN_AUTH_PASSKEY_ORIGINS;
            delete process.env.SPFN_AUTH_MFA_ISSUER;
            await getTestDb().execute(sql`DROP SCHEMA IF EXISTS spfn_custody CASCADE`);
            await teardownTestDb();
        });

        beforeEach(async () =>
        {
            resetIdentityPiiConfig();
            custodyCore.resetCustodyForTests();
            __resetChannelsForTests();
            __resetDeletionForTests();
            resetPasswordRuleForTests();
            resetSignInGuardForTests();
            configureAuth({ oauthEmailMatch: undefined, beforeRegister: undefined });
            delete process.env.SPFN_AUTH_ADMIN_ACCOUNTS;
            delete process.env.SPFN_AUTH_ROLE_EMAIL_DOMAINS;

            await clearTables(getTestDb());
            await truncateActiveCustodyTables();

            sendEmail.mockReset();
            sendEmail.mockResolvedValue({ success: true });
            sendSMS.mockReset();
            sendSMS.mockResolvedValue({ success: true });
            boss.send.mockReset();
            boss.send.mockResolvedValue('job-custody');
            bossState.present = true;
            resetLinkMailFallbackWarning();
            oauthIdentities.clear();
            installKakaoStandIn();

            const policy = custodyCore.defineCustodyPolicy({ cellId: 'cell-auth-523-e2e' });
            const kms = custodyKms.createMemoryKmsProviderForTest({ masterSeed: 'custody-523-master-seed' });
            custodyCore.configureCustody({
                policy,
                kms,
                auditSink: () => 
                {},
            });

            const custodyAdapter = custodyAuth.createCustodyAuthAdapter();

            // Compile-time bidirectional structural assignability check
            expectTypeOf(custodyAdapter).toMatchTypeOf<IdentityPiiPort>();
            expectTypeOf<IdentityPiiPort>().toMatchTypeOf<CustodyIdentityPiiPort>();
            port = custodyAdapter;

            configureIdentityPii({
                port,
                strictTokenOnly: true,
                autoBackfillOnBoot: false,
            });
            // Warm lookup/encryption/audit data keys before running transactional tests
            await port.lookupDigestForAuthEmail('warmup@example.invalid');

            await initializeAuth();
        });

        afterEach(() =>
        {
            vi.restoreAllMocks();
        });

        it('1. Admin seed (SPFN_AUTH_ADMIN_ACCOUNTS), direct usersRepository.create, and concurrent 23505 rollback with zero orphan custody rows', async () =>
        {
            process.env.SPFN_AUTH_ADMIN_ACCOUNTS = JSON.stringify([
                {
                    email: 'SeedAdmin@Corp.Example.com',
                    password: PASSWORD,
                    role: 'superadmin',
                },
            ]);

            await ensureAdminExists();

            const seeded = await usersRepository.findByEmail('seedadmin@corp.example.com');
            expect(seeded).not.toBeNull();
            expect(isEmailPiiToken(seeded!.email)).toBe(true);
            expect(seeded!.emailLookupDigest).toBeInstanceOf(Buffer);
            expect(seeded!.emailSubjectId).toMatch(/^sub_/);

            const [seedCustodyRow] = await getTestDb().execute<{ retention_until: Date | null }>(
                sql`SELECT retention_until FROM spfn_custody.subject_values WHERE subject_id = ${seeded!.emailSubjectId}`,
            );
            expect(seedCustodyRow?.retention_until).toBeNull();

            // Re-running admin seed with different casing skips idempotently
            process.env.SPFN_AUTH_ADMIN_ACCOUNTS = JSON.stringify([
                {
                    email: 'SEEDADMIN@corp.example.com',
                    password: PASSWORD,
                    role: 'superadmin',
                },
            ]);
            await ensureAdminExists();
            const allSeeded = await getTestDb().select().from(users);
            expect(allSeeded).toHaveLength(1);

            // Direct usersRepository.create + concurrent duplicate race
            const userRole = (await getRoleByName('user'))!;
            const directUser = await usersRepository.create({
                email: 'Direct.Create@Example.com',
                roleId: userRole.id,
                status: 'active',
                passwordChangeRequired: false,
            });
            expect(isEmailPiiToken(directUser.email)).toBe(true);

            const [{ count: beforeRaceCount }] = await getTestDb().execute<{ count: string }>(
                sql`SELECT count(*)::text AS count FROM spfn_custody.subject_values`,
            );

            const raceResults = await Promise.allSettled([
                usersRepository.create({
                    email: 'Concurrent.Dup@Example.com',
                    roleId: userRole.id,
                    status: 'active',
                    passwordChangeRequired: false,
                }),
                usersRepository.create({
                    email: 'concurrent.dup@example.com',
                    roleId: userRole.id,
                    status: 'active',
                    passwordChangeRequired: false,
                }),
            ]);

            const fulfilled = raceResults.filter((r): r is PromiseFulfilledResult<typeof directUser> => r.status === 'fulfilled');
            const rejected = raceResults.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

            expect(fulfilled).toHaveLength(1);
            expect(rejected).toHaveLength(1);
            expect(isUniqueViolation(rejected[0]!.reason)).toBe(true);

            // Zero orphan spfn_custody.subject_values rows after loser transaction rolled back!
            const [{ count: afterRaceCount }] = await getTestDb().execute<{ count: string }>(
                sql`SELECT count(*)::text AS count FROM spfn_custody.subject_values`,
            );
            expect(Number(afterRaceCount) - Number(beforeRaceCount)).toBe(1);

            const macReport = await custodyCore.verifyAccessRecords();
            expect(macReport.valid).toBe(true);
            expect(macReport.tamperedIds).toEqual([]);
        });

        it('2. Verification code + registerService: val_e_* code target, ed1:<hex> JWT without plaintext, permanent user subject vs isolated ephemeral code subject', async () =>
        {
            await sendVerificationCodeService({
                target: 'Register.User@Example.com',
                targetType: 'email',
                purpose: 'registration',
            });

            const queued = await drainQueuedLinkMail();
            expect(queued).toHaveLength(1);
            expect(queued[0]!.kind).toBe('verification-code');
            expect(JSON.stringify(queued)).not.toContain('register.user');
            expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
                to: 'register.user@example.com',
                template: 'verification-code',
            }));

            const [codeRow] = await getTestDb().select().from(verificationCodes);
            expect(codeRow).toBeDefined();
            expect(isEmailPiiToken(codeRow!.target)).toBe(true);
            expect(codeRow!.targetLookupDigest).toEqual(await port.lookupDigestForAuthEmail('register.user@example.com'));
            expect(codeRow!.targetSubjectId).toMatch(/^sub_/);

            const [ephemeralSubjectRow] = await getTestDb().execute<{ retention_until: Date | null }>(
                sql`SELECT retention_until FROM spfn_custody.subject_values WHERE subject_id = ${codeRow!.targetSubjectId}`,
            );
            expect(ephemeralSubjectRow?.retention_until).not.toBeNull();

            const verified = await verifyCodeService({
                target: 'REGISTER.USER@EXAMPLE.COM',
                targetType: 'email',
                code: codeRow!.code,
                purpose: 'registration',
            });
            expect(verified.valid).toBe(true);
            expect(verified.verificationToken).not.toContain('register.user');
            expect(verified.verificationToken).not.toContain('example.com');

            const decodedJwt = jwt.decode(verified.verificationToken) as { target: string };
            expect(decodedJwt.target).toBe(formatDigestTarget(codeRow!.targetLookupDigest!));

            const device = createDeviceMaterial('reg');
            const registered = await registerService({
                email: 'Register.User@Example.com',
                verificationToken: verified.verificationToken,
                password: PASSWORD,
                ...device,
            });
            expect(isEmailPiiToken(registered.email)).toBe(true);

            const createdUser = await usersRepository.findByIdOnPrimary(Number(registered.userId));
            expect(createdUser).not.toBeNull();
            expect(isEmailPiiToken(createdUser!.email)).toBe(true);
            expect(createdUser!.emailSubjectId).not.toBe(codeRow!.targetSubjectId);

            const [permanentSubjectRow] = await getTestDb().execute<{ retention_until: Date | null }>(
                sql`SELECT retention_until FROM spfn_custody.subject_values WHERE subject_id = ${createdUser!.emailSubjectId}`,
            );
            expect(permanentSubjectRow?.retention_until).toBeNull();
        });

        it('3. Password loginService + sign-in-guard lockAccountByEmailOrPhone: case-insensitive match, wrong password 401, malformed non-email 401 (never 400)', async () =>
        {
            const userRole = (await getRoleByName('user'))!;
            const passwordHash = (await hashPassword(PASSWORD)) as never;
            const user = await usersRepository.create({
                email: 'login.owner@example.com',
                passwordHash,
                roleId: userRole.id,
                emailVerifiedAt: new Date(),
                passwordChangeRequired: false,
                status: 'active',
            });

            const guardEvents: string[] = [];
            configureSignIn({
                admit: async (attempt, call) =>
                {
                    guardEvents.push(`admit:${call}:${attempt.user?.id ?? 'none'}`);

                    return undefined;
                },
                settled: async (outcome) =>
                {
                    guardEvents.push(`settled:${outcome.result}:${outcome.result === 'failed' ? outcome.reason : 'ok'}`);
                },
            });

            // Case-insensitive login succeeds
            const loginResult = await loginService({
                email: '  LOGIN.OWNER@EXAMPLE.COM  ',
                password: PASSWORD,
                ...createDeviceMaterial('login-ok'),
            });
            expect(loginResult.mfaRequired).toBe(false);
            expect(loginResult.userId).toBe(String(user.id));
            expect(guardEvents).toContain(`admit:before-proof:${user.id}`);
            expect(guardEvents).toContain('settled:succeeded:ok');

            // Wrong password -> 401 InvalidCredentialsError
            await expect(loginService({
                email: 'login.owner@example.com',
                password: 'WrongPassword999!',
                ...createDeviceMaterial('login-wrong'),
            })).rejects.toBeInstanceOf(InvalidCredentialsError);

            // Malformed non-email strings -> 401 InvalidCredentialsError (never 400 ValidationError)
            for (const malformed of ['not-an-email', 'missing-tld@localhost', user.email!])
            {
                await expect(loginService({
                    email: malformed,
                    password: PASSWORD,
                    ...createDeviceMaterial('login-malformed'),
                })).rejects.toBeInstanceOf(InvalidCredentialsError);
            }

            // Direct lockAccountByEmailOrPhone inside transaction
            await runInTransaction(async () =>
            {
                const locked = await usersRepository.lockAccountByEmailOrPhone('Login.Owner@Example.com');
                expect(locked?.id).toBe(user.id);
            });

            await runInTransaction(async () =>
            {
                const missing = await usersRepository.lockAccountByEmailOrPhone('not-an-email-at-all');
                expect(missing).toBeNull();
            });
        });

        it('4. signup-link: val_e_* storage, send access_record on delivery, permanent subject creation + ephemeral subject destruction, and zero-plaintext account-exists job payload', async () =>
        {
            const seenByPasswordRule: Array<string | null> = [];
            configurePasswordRule({
                validate: (_pw, subject) =>
                {
                    seenByPasswordRule.push(subject.email);

                    return [];
                },
            });

            await requestSignupLinkService({
                email: 'Signup.Flow@Example.com',
                returnPath: '/welcome',
            });

            expect(boss.send).toHaveBeenCalledTimes(1);
            const firstPayload = boss.send.mock.calls[0]![1] as LinkMailPayload;
            expect(firstPayload.kind).toBe('signup-link');
            expect(JSON.stringify(firstPayload)).not.toContain('signup.flow');
            boss.send.mockClear();

            const [pendingRow] = await getTestDb().select().from(signupLinkTokens);
            expect(pendingRow).toBeDefined();
            expect(isEmailPiiToken(pendingRow!.email)).toBe(true);
            expect(pendingRow!.emailSubjectId).toMatch(/^sub_/);

            await issueSignupLink(pendingRow!.id);
            expect(sendEmail).toHaveBeenCalledTimes(1);
            const sentMail = sendEmail.mock.calls[0]![0] as { to: string; data: { confirmUrl: string } };
            expect(sentMail.to).toBe('signup.flow@example.com');

            const sendAuditRows = await getTestDb().execute<{ operation: string; reason: string | null }>(
                sql`SELECT operation, reason FROM spfn_custody.access_records WHERE operation = 'send' AND reason = 'signup_link'`,
            );
            expect(sendAuditRows).toHaveLength(1);

            const linkToken = extractTokenFromConfirmUrl(sentMail.data.confirmUrl);
            const confirmed = await confirmSignupLinkService({ token: linkToken });

            const completed = await completeSignupService({
                setupSecret: confirmed.setupSecret,
                password: PASSWORD,
                ...createDeviceMaterial('signup-complete'),
            });

            expect(seenByPasswordRule).toEqual(['signup.flow@example.com']);
            const createdUser = await usersRepository.findByIdOnPrimary(Number(completed.userId));
            expect(createdUser).not.toBeNull();
            expect(isEmailPiiToken(createdUser!.email)).toBe(true);
            expect(createdUser!.emailSubjectId).not.toBe(pendingRow!.emailSubjectId);

            // Permanent user subject has retention_until === null
            const [permRow] = await getTestDb().execute<{ retention_until: Date | null; ciphertext: Buffer | null }>(
                sql`SELECT retention_until, ciphertext FROM spfn_custody.subject_values WHERE subject_id = ${createdUser!.emailSubjectId}`,
            );
            expect(permRow?.retention_until).toBeNull();
            expect(permRow?.ciphertext).not.toBeNull();

            // Ephemeral signup-link subject was destroyed on completion!
            const [destroyedSignupRow] = await getTestDb().execute<{ ciphertext: Buffer | null; destruction_record_id: string | null }>(
                sql`SELECT ciphertext, destruction_record_id::text FROM spfn_custody.subject_values WHERE subject_id = ${pendingRow!.emailSubjectId}`,
            );
            expect(destroyedSignupRow?.ciphertext).toBeNull();
            expect(destroyedSignupRow?.destruction_record_id).not.toBeNull();

            // Requesting signup-link for the now-existing email writes ed1:<hex> notice window
            // and queues val_e_* (NEVER plaintext email!) in pg-boss!
            sendEmail.mockClear();
            await requestSignupLinkService({ email: 'SIGNUP.FLOW@EXAMPLE.COM' });

            const [noticeRow] = await getTestDb().select().from(accountExistsNotices);
            expect(noticeRow).toBeDefined();
            expect(noticeRow!.target).toBe(formatDigestTarget(createdUser!.emailLookupDigest!));
            expect(noticeRow!.target).not.toContain('@');

            expect(boss.send).toHaveBeenCalledTimes(1);
            const noticePayload = boss.send.mock.calls[0]![1] as Extract<LinkMailPayload, { kind: 'account-exists' }>;
            expect(noticePayload.kind).toBe('account-exists');
            expect(isEmailPiiToken(noticePayload.target)).toBe(true);
            expect(JSON.stringify(noticePayload)).not.toContain('@');
            expect(JSON.stringify(noticePayload)).not.toContain('signup.flow');

            await drainQueuedLinkMail();
            expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
                to: 'signup.flow@example.com',
                template: 'account-exists',
            }));
        });

        it('5. password-reset: stores val_e_*, delivers reset link to opened email, passes opened email to password.validate, and signs in', async () =>
        {
            const userRole = (await getRoleByName('user'))!;
            const user = await usersRepository.create({
                email: 'reset.owner@example.com',
                passwordHash: (await hashPassword(PASSWORD)) as never,
                roleId: userRole.id,
                emailVerifiedAt: new Date(),
                passwordChangeRequired: false,
                status: 'active',
            });

            const ruleSubjects: Array<{ channel: string; email: string | null }> = [];
            configurePasswordRule({
                validate: (_pw, subject) =>
                {
                    ruleSubjects.push({ channel: subject.channel, email: subject.email });

                    return [];
                },
            });

            await requestPasswordResetService({ email: 'Reset.Owner@Example.com' });
            boss.send.mockClear();

            const [resetRow] = await getTestDb().select().from(passwordResetTokens);
            expect(resetRow).toBeDefined();
            expect(isEmailPiiToken(resetRow!.email)).toBe(true);

            await issuePasswordResetLink(resetRow!.id);
            expect(sendEmail).toHaveBeenCalledTimes(1);
            const resetMail = sendEmail.mock.calls[0]![0] as { to: string; data: { confirmUrl: string } };
            expect(resetMail.to).toBe('reset.owner@example.com');

            const resetToken = extractTokenFromConfirmUrl(resetMail.data.confirmUrl);
            const confirmed = await confirmPasswordResetService({ token: resetToken });

            const resetCompleteResult = await completePasswordResetService({
                setupSecret: confirmed.setupSecret,
                password: NEW_PASSWORD,
                ...createDeviceMaterial('reset-complete'),
            });

            expect(resetCompleteResult.mfaRequired).toBe(false);
            expect(resetCompleteResult.userId).toBe(String(user.id));
            expect(ruleSubjects).toEqual([{ channel: 'reset', email: 'reset.owner@example.com' }]);

            // Sign in with the new password
            const relogin = await loginService({
                email: 'reset.owner@example.com',
                password: NEW_PASSWORD,
                ...createDeviceMaterial('post-reset-login'),
            });
            expect(relogin.mfaRequired).toBe(false);
        });

        it('6. invitations: stores val_e_*, enforces SPFN_AUTH_ROLE_EMAIL_DOMAINS + beforeRegister + password.validate on opened email, and destroys ephemeral subjects on accept / cancel / delete', async () =>
        {
            configureChannels({ invitations: true });
            process.env.SPFN_AUTH_ROLE_EMAIL_DOMAINS = 'admin=corp.example.com';

            const superadminRole = (await getRoleByName('superadmin'))!;
            const adminRole = (await getRoleByName('admin'))!;
            const inviter = await usersRepository.create({
                email: 'boss@corp.example.com',
                passwordHash: (await hashPassword(PASSWORD)) as never,
                roleId: superadminRole.id,
                emailVerifiedAt: new Date(),
                passwordChangeRequired: false,
                status: 'active',
            });

            const beforeRegisterEmails: Array<string | undefined> = [];
            configureAuth({
                beforeRegister: async (ctx) =>
                {
                    beforeRegisterEmails.push(ctx.email);
                },
            });

            const ruleEmails: Array<string | null> = [];
            configurePasswordRule({
                validate: (_pw, subject) =>
                {
                    ruleEmails.push(subject.email);

                    return [];
                },
            });

            const issued = await createInvitation({
                email: 'Invitee.One@Corp.Example.com',
                roleId: adminRole.id,
                invitedBy: inviter.id,
            });

            expect(isEmailPiiToken(issued.invitation.email)).toBe(true);
            expect(issued.invitation.emailSubjectId).toMatch(/^sub_/);

            // Duplicate pending invitation in different case is rejected
            await expect(createInvitation({
                email: 'invitee.one@corp.example.com',
                roleId: adminRole.id,
                invitedBy: inviter.id,
            })).rejects.toBeInstanceOf(ConflictError);

            const accepted = await acceptInvitation({
                token: issued.token,
                password: PASSWORD,
                ...createDeviceMaterial('invite-accept'),
            });
            expect(accepted.role).toBe('admin');
            expect(isEmailPiiToken(accepted.email)).toBe(true);
            expect(beforeRegisterEmails).toEqual(['invitee.one@corp.example.com']);
            expect(ruleEmails).toEqual(['invitee.one@corp.example.com']);

            const [destroyedAccepted] = await getTestDb().execute<{ ciphertext: Buffer | null }>(
                sql`SELECT ciphertext FROM spfn_custody.subject_values WHERE subject_id = ${issued.invitation.emailSubjectId}`,
            );
            expect(destroyedAccepted?.ciphertext).toBeNull();

            // Cancel invitation destroys ephemeral custody subject
            const toCancel = await createInvitation({
                email: 'cancel.me@corp.example.com',
                roleId: adminRole.id,
                invitedBy: inviter.id,
            });
            await cancelInvitation(toCancel.invitation.id, inviter.id, 'no longer needed');
            const [destroyedCancelled] = await getTestDb().execute<{ ciphertext: Buffer | null }>(
                sql`SELECT ciphertext FROM spfn_custody.subject_values WHERE subject_id = ${toCancel.invitation.emailSubjectId}`,
            );
            expect(destroyedCancelled?.ciphertext).toBeNull();

            // Delete invitation destroys ephemeral custody subject
            const toDelete = await createInvitation({
                email: 'delete.me@corp.example.com',
                roleId: adminRole.id,
                invitedBy: inviter.id,
            });
            await deleteInvitation(toDelete.invitation.id);
            const [destroyedDeleted] = await getTestDb().execute<{ ciphertext: Buffer | null }>(
                sql`SELECT ciphertext FROM spfn_custody.subject_values WHERE subject_id = ${toDelete.invitation.emailSubjectId}`,
            );
            expect(destroyedDeleted?.ciphertext).toBeNull();
        });

        it('7. OAuth / OAuth-link / OAuth-native: attach, unverified/separate email=null with recorded email_subject_id, fillEmailIfUnheld backfill, and zero-plaintext MFA 202 login_event', async () =>
        {
            const userRole = (await getRoleByName('user'))!;

            // 7a. Verified email match ('attach') via web oauthCallbackService
            const existingOwner = await usersRepository.create({
                email: 'oauth.owner@example.com',
                passwordHash: (await hashPassword(PASSWORD)) as never,
                roleId: userRole.id,
                emailVerifiedAt: new Date(),
                passwordChangeRequired: false,
                status: 'active',
            });

            oauthIdentities.set('code-attach', {
                providerUserId: 'kakao-attach-1',
                email: 'OAuth.Owner@Example.com',
                emailVerified: true,
                name: 'Attached Owner',
            });

            const webDevice = createDeviceMaterial('oauth-web');
            const started = await oauthStartService({
                provider: 'kakao',
                returnUrl: '/dashboard',
                nonce: 'csrf-nonce-1',
                ...webDevice,
            });
            const stateParam = new URL(started.authUrl).searchParams.get('state')!;
            const callbackRes = await oauthCallbackService({
                provider: 'kakao',
                code: 'code-attach',
                state: stateParam,
                expectedNonce: 'csrf-nonce-1',
            });
            expect(callbackRes.userId).toBe(String(existingOwner.id));
            expect(callbackRes.isNewUser).toBe(false);

            const [attachedSocial] = await getTestDb()
                .select()
                .from(userSocialAccounts)
                .where(eq(userSocialAccounts.userId, existingOwner.id));
            expect(isEmailPiiToken(attachedSocial!.providerEmail)).toBe(true);

            // 7b. Unverified email login -> users.email = null, user_social_accounts.provider_email = val_e_*,
            // and users.email_subject_id recorded; subsequent verified login fills users.email!
            oauthIdentities.set('native-unverified', {
                providerUserId: 'kakao-unverified-2',
                email: 'Deferred.Verify@Example.com',
                emailVerified: false,
                name: 'Unverified Social',
            });

            const unverifiedDev = createDeviceMaterial('native-unverified');
            const unverifiedLogin = await oauthNativeService({
                provider: 'kakao',
                idToken: 'native-unverified',
                nonce: unverifiedDev.fingerprint,
                ...unverifiedDev,
            });
            expect(unverifiedLogin.mfaRequired).toBe(false);
            const socialUserId = Number(unverifiedLogin.userId);

            const beforeBackfillUser = await usersRepository.findByIdOnPrimary(socialUserId);
            expect(beforeBackfillUser!.email).toBeNull();
            expect(beforeBackfillUser!.emailSubjectId).toMatch(/^sub_/);

            const [unverifiedSocial] = await getTestDb()
                .select()
                .from(userSocialAccounts)
                .where(eq(userSocialAccounts.userId, socialUserId));
            expect(isEmailPiiToken(unverifiedSocial!.providerEmail)).toBe(true);

            // Enrol TOTP on this email=null social account and trigger MFA 202 challenge on a new device!
            // Verify mfa_challenges.login_event.email is undefined (NEVER raw identity.email!)
            const totpSetup = await startTotpEnrolmentService(socialUserId, deviceKeyCredential(unverifiedDev.keyId));
            const totpCode = hotp(decodeBase32(totpSetup.secret), totpStep(Date.now()));
            await confirmTotpEnrolmentService({
                userId: socialUserId,
                credential: deviceKeyCredential(unverifiedDev.keyId),
                code: totpCode,
            });

            const mfaUnverifiedDev = createDeviceMaterial('native-mfa-null-email');
            const mfaUnverifiedRes = await oauthNativeService({
                provider: 'kakao',
                idToken: 'native-unverified',
                nonce: mfaUnverifiedDev.fingerprint,
                ...mfaUnverifiedDev,
            });
            expect(mfaUnverifiedRes.mfaRequired).toBe(true);

            const [nullEmailChallenge] = await getTestDb()
                .select()
                .from(mfaChallenges)
                .where(eq(mfaChallenges.userId, socialUserId));
            expect(nullEmailChallenge).toBeDefined();
            expect(nullEmailChallenge!.loginEvent?.email).toBeUndefined();
            expect(JSON.stringify(nullEmailChallenge!.loginEvent)).not.toContain('deferred.verify');
            expect(JSON.stringify(nullEmailChallenge!.loginEvent)).not.toContain('Deferred.Verify');

            // Now provider reports emailVerified: true -> backfillVerifiedEmail (fillEmailIfUnheld) populates users.email = val_e_*
            oauthIdentities.set('native-now-verified', {
                providerUserId: 'kakao-unverified-2',
                email: 'Deferred.Verify@Example.com',
                emailVerified: true,
                name: 'Now Verified Social',
            });
            const mfaVerifiedDev = createDeviceMaterial('native-mfa-token-email');
            const mfaVerifiedRes = await oauthNativeService({
                provider: 'kakao',
                idToken: 'native-now-verified',
                nonce: mfaVerifiedDev.fingerprint,
                ...mfaVerifiedDev,
            });
            expect(mfaVerifiedRes.mfaRequired).toBe(true);

            const afterBackfillUser = await usersRepository.findByIdOnPrimary(socialUserId);
            expect(isEmailPiiToken(afterBackfillUser!.email)).toBe(true);
            expect(afterBackfillUser!.emailLookupDigest).toEqual(
                await port.lookupDigestForAuthEmail('deferred.verify@example.com'),
            );

            const challenges = await getTestDb()
                .select()
                .from(mfaChallenges)
                .where(eq(mfaChallenges.userId, socialUserId));
            const latestChallenge = challenges.sort((a, b) => b.id - a.id)[0]!;
            expect(latestChallenge.loginEvent?.email).toBe(afterBackfillUser!.email);
            expect(JSON.stringify(latestChallenge.loginEvent)).not.toContain('deferred.verify');

            // 7c. OAuth-link (startOAuthLinkService + oauthLinkCallbackService) stores val_e_*
            const linkTargetUser = await usersRepository.create({
                email: 'link.holder@example.com',
                passwordHash: (await hashPassword(PASSWORD)) as never,
                roleId: userRole.id,
                emailVerifiedAt: new Date(),
                passwordChangeRequired: false,
                status: 'active',
            });
            const linkSessionDev = createDeviceMaterial('link-session');
            await loginService({
                email: 'link.holder@example.com',
                password: PASSWORD,
                ...linkSessionDev,
            });

            oauthIdentities.set('code-link-provider', {
                providerUserId: 'kakao-linked-99',
                email: 'linked.social@example.org',
                emailVerified: true,
            });

            const linkStarted = await startOAuthLinkService({
                provider: 'kakao',
                userId: linkTargetUser.id,
                credential: deviceKeyCredential(linkSessionDev.keyId),
                returnUrl: '/settings',
                nonce: 'link-nonce-1',
                startId: 'start-1',
            });
            const linkStateRaw = new URL(linkStarted.authUrl).searchParams.get('state')!;
            const { openOAuthLinkState } = await import('@/server/lib/oauth');
            const openedLinkState = (await openOAuthLinkState(linkStateRaw))!;

            const linkOutcome = await oauthLinkCallbackService({
                provider: 'kakao',
                code: 'code-link-provider',
                state: linkStateRaw,
                link: openedLinkState,
            });
            expect(linkOutcome).toBe('linked');

            const [linkedSocial] = await getTestDb()
                .select()
                .from(userSocialAccounts)
                .where(eq(userSocialAccounts.userId, linkTargetUser.id));
            expect(isEmailPiiToken(linkedSocial!.providerEmail)).toBe(true);
        });

        it('8. SPFN_AUTH_ROLE_EMAIL_DOMAINS: resolveRoleInForce, listRoleEmailDomainViolations, assertRoleEmailDomainPolicy, updateUserService, and demoteRoleEmailDomainViolations', async () =>
        {
            const superadminRole = (await getRoleByName('superadmin'))!;
            const adminRole = (await getRoleByName('admin'))!;
            const userRole = (await getRoleByName('user'))!;

            const superadmin = await usersRepository.create({
                email: 'chief@corp.example.com',
                passwordHash: (await hashPassword(PASSWORD)) as never,
                roleId: superadminRole.id,
                emailVerifiedAt: new Date(),
                passwordChangeRequired: false,
                status: 'active',
            });

            const validAdmin = await usersRepository.create({
                email: 'staff@corp.example.com',
                passwordHash: (await hashPassword(PASSWORD)) as never,
                roleId: adminRole.id,
                emailVerifiedAt: new Date(),
                passwordChangeRequired: false,
                status: 'active',
            });

            // Created before policy is enabled so stored role is admin on an outside domain
            const outsideAdmin = await usersRepository.create({
                email: 'contractor@external.example.org',
                passwordHash: (await hashPassword(PASSWORD)) as never,
                roleId: adminRole.id,
                emailVerifiedAt: new Date(),
                passwordChangeRequired: false,
                status: 'active',
            });

            const candidateCorp = await usersRepository.create({
                email: 'promote.me@corp.example.com',
                passwordHash: (await hashPassword(PASSWORD)) as never,
                roleId: userRole.id,
                emailVerifiedAt: new Date(),
                passwordChangeRequired: false,
                status: 'active',
            });

            const candidateExternal = await usersRepository.create({
                email: 'outsider@external.example.org',
                passwordHash: (await hashPassword(PASSWORD)) as never,
                roleId: userRole.id,
                emailVerifiedAt: new Date(),
                passwordChangeRequired: false,
                status: 'active',
            });

            process.env.SPFN_AUTH_ROLE_EMAIL_DOMAINS = 'superadmin=corp.example.com;admin=corp.example.com';

            await expect(assertRoleEmailDomainPolicy()).resolves.toBeUndefined();

            const validLoaded = (await usersRepository.findByIdWithRoleOnPrimary(validAdmin.id))!;
            const outsideLoaded = (await usersRepository.findByIdWithRoleOnPrimary(outsideAdmin.id))!;
            expect((await resolveRoleInForce(validLoaded))?.name).toBe('admin');
            expect((await resolveRoleInForce(outsideLoaded))?.name).toBe('user');

            const violations = await listRoleEmailDomainViolations();
            expect(violations).toEqual([
                { userId: outsideAdmin.id, roleName: 'admin', reason: 'domain' },
            ]);
            expect(JSON.stringify(violations)).not.toContain('contractor');

            // updateUserService allows allowed domain and refuses disallowed domain
            await expect(updateUserService(candidateCorp.id, { roleId: adminRole.id })).resolves.toBeUndefined();
            await expect(updateUserService(candidateExternal.id, { roleId: adminRole.id }))
                .rejects.toBeInstanceOf(RoleEmailDomainNotAllowedError);

            // demoteRoleEmailDomainViolations demotes outsideAdmin while keeping superadmin & validAdmin intact
            const demoted = await demoteRoleEmailDomainViolations();
            expect(demoted.map(v => v.userId)).toEqual([outsideAdmin.id]);
            expect((await usersRepository.findByIdOnPrimary(outsideAdmin.id))!.roleId).toBe(userRole.id);
            expect((await usersRepository.findByIdOnPrimary(superadmin.id))!.roleId).toBe(superadminRole.id);
        });

        it('9. WebAuthn passkey registration & TOTP enrolment use opened email (or fallback username/publicId), never raw val_e_*', async () =>
        {
            const userRole = (await getRoleByName('user'))!;
            const emailUser = await usersRepository.create({
                email: 'authenticator.owner@example.com',
                passwordHash: (await hashPassword(PASSWORD)) as never,
                roleId: userRole.id,
                emailVerifiedAt: new Date(),
                passwordChangeRequired: false,
                status: 'active',
            });
            const emailDev = createDeviceMaterial('auth-email-dev');
            await loginService({
                email: 'authenticator.owner@example.com',
                password: PASSWORD,
                ...emailDev,
            });

            const passkeyOptions = await startPasskeyEnrollmentService({
                userId: emailUser.id,
                credential: deviceKeyCredential(emailDev.keyId),
            });
            expect(passkeyOptions.user.name).toBe('authenticator.owner@example.com');
            expect(passkeyOptions.user.displayName).toBe('authenticator.owner@example.com');
            expect(passkeyOptions.user.name).not.toContain('val_e_');

            const totpResult = await startTotpEnrolmentService(emailUser.id, deviceKeyCredential(emailDev.keyId));
            expect(decodeURIComponent(totpResult.otpauthUri)).toContain('authenticator.owner@example.com');
            expect(totpResult.otpauthUri).not.toContain('val_e_');

            // Fallback user with email = null and username = 'passkey_fallback'
            const phoneOnlyUser = await usersRepository.create({
                email: null,
                phone: '+821055556666',
                username: 'passkey_fallback',
                passwordHash: (await hashPassword(PASSWORD)) as never,
                roleId: userRole.id,
                phoneVerifiedAt: new Date(),
                passwordChangeRequired: false,
                status: 'active',
            });
            const phoneDev = createDeviceMaterial('auth-phone-dev');
            await loginService({
                phone: '+821055556666',
                password: PASSWORD,
                ...phoneDev,
            });

            const fallbackPasskey = await startPasskeyEnrollmentService({
                userId: phoneOnlyUser.id,
                credential: deviceKeyCredential(phoneDev.keyId),
            });
            expect(fallbackPasskey.user.name).toBe('passkey_fallback');

            const fallbackTotp = await startTotpEnrolmentService(phoneOnlyUser.id, deviceKeyCredential(phoneDev.keyId));
            expect(decodeURIComponent(fallbackTotp.otpauthUri)).toContain('passkey_fallback');
        });

        it('10. account-deletion purge (anonymize AND hard-delete): destroys custody subjects, cleans target-keyed rows, verifies MAC chain, and leaves 0 plaintext emails across all 8 tables', async () =>
        {
            const userRole = (await getRoleByName('user'))!;

            // --- Account A: anonymize ---
            configureDeletion({ purgeStrategy: 'anonymize', gracePeriodDays: 30 });
            const anonUser = await usersRepository.create({
                email: 'purge.anon@example.com',
                passwordHash: (await hashPassword(PASSWORD)) as never,
                roleId: userRole.id,
                emailVerifiedAt: new Date(),
                passwordChangeRequired: false,
                status: 'active',
            });
            const anonEmailToken = anonUser.email!;
            const anonSubjectId = anonUser.emailSubjectId!;

            // Create target-keyed rows (verification_codes + account_exists_notices via duplicate registration code)
            await sendVerificationCodeService({
                target: 'purge.anon@example.com',
                targetType: 'email',
                purpose: 'registration',
            });
            boss.send.mockClear();

            await requestAccountDeletionService(anonUser.id, { requestedBy: 'admin' });
            const anonPurged = await purgeUserService(anonUser.id);
            expect(anonPurged.outcome).toBe('purged');

            const anonAfter = await usersRepository.findByIdOnPrimary(anonUser.id);
            expect(anonAfter).not.toBeNull();
            expect(anonAfter!.deletion).toBe('deleted');
            expect(anonAfter!.email).toBeNull();
            expect(anonAfter!.emailLookupDigest).toBeNull();
            expect(anonAfter!.emailSubjectId).toBeNull();
            expect(await port.openAccountEmailForSend(anonEmailToken)).toBeNull();

            const [anonCustodyRow] = await getTestDb().execute<{ ciphertext: Buffer | null; destruction_record_id: string | null }>(
                sql`SELECT ciphertext, destruction_record_id::text FROM spfn_custody.subject_values WHERE subject_id = ${anonSubjectId}`,
            );
            expect(anonCustodyRow?.ciphertext).toBeNull();
            expect(anonCustodyRow?.destruction_record_id).not.toBeNull();

            // --- Account B: hard-delete ---
            __resetDeletionForTests();
            configureDeletion({ purgeStrategy: 'hard-delete', gracePeriodDays: 30 });
            const hardUser = await usersRepository.create({
                email: 'purge.hard@example.com',
                passwordHash: (await hashPassword(PASSWORD)) as never,
                roleId: userRole.id,
                emailVerifiedAt: new Date(),
                passwordChangeRequired: false,
                status: 'active',
            });
            const hardEmailToken = hardUser.email!;
            const hardSubjectId = hardUser.emailSubjectId!;

            await sendVerificationCodeService({
                target: 'purge.hard@example.com',
                targetType: 'email',
                purpose: 'account_deletion',
            });
            boss.send.mockClear();

            await requestAccountDeletionService(hardUser.id, { requestedBy: 'admin' });
            const hardPurged = await purgeUserService(hardUser.id);
            expect(hardPurged.outcome).toBe('purged');

            expect(await usersRepository.findByIdOnPrimary(hardUser.id)).toBeNull();
            expect(await port.openAccountEmailForSend(hardEmailToken)).toBeNull();

            const [hardCustodyRow] = await getTestDb().execute<{ ciphertext: Buffer | null; destruction_record_id: string | null }>(
                sql`SELECT ciphertext, destruction_record_id::text FROM spfn_custody.subject_values WHERE subject_id = ${hardSubjectId}`,
            );
            expect(hardCustodyRow?.ciphertext).toBeNull();
            expect(hardCustodyRow?.destruction_record_id).not.toBeNull();

            // Verify target-keyed tables were cleaned up
            expect(await getTestDb().select().from(verificationCodes)).toHaveLength(0);
            expect(await getTestDb().select().from(accountExistsNotices)).toHaveLength(0);

            // Verify custody access_records MAC integrity across the whole lifecycle
            const macVerification = await custodyCore.verifyAccessRecords();
            expect(macVerification.checkedCount).toBeGreaterThan(0);
            expect(macVerification.valid).toBe(true);
            expect(macVerification.tamperedIds).toEqual([]);

            // Verify zero plaintext email across all 8 spfn_auth tables
            const zeroReport = await verifyIdentityPiiZeroPlaintext();
            expect(zeroReport.ok).toBe(true);

            const [atSignCounts] = await getTestDb().execute<Record<string, number>>(sql`
                SELECT
                    (SELECT count(*)::int FROM spfn_auth.users WHERE email LIKE '%@%') AS users_at,
                    (SELECT count(*)::int FROM spfn_auth.verification_codes WHERE target LIKE '%@%') AS codes_at,
                    (SELECT count(*)::int FROM spfn_auth.account_exists_notices WHERE target LIKE '%@%') AS notices_at,
                    (SELECT count(*)::int FROM spfn_auth.signup_link_tokens WHERE email LIKE '%@%') AS signup_at,
                    (SELECT count(*)::int FROM spfn_auth.password_reset_tokens WHERE email LIKE '%@%') AS reset_at,
                    (SELECT count(*)::int FROM spfn_auth.user_invitations WHERE email LIKE '%@%') AS invites_at,
                    (SELECT count(*)::int FROM spfn_auth.user_social_accounts WHERE provider_email LIKE '%@%') AS social_at,
                    (SELECT count(*)::int FROM spfn_auth.mfa_challenges WHERE (login_event->>'email') LIKE '%@%') AS mfa_at
            `);
            expect(atSignCounts).toEqual({
                users_at: 0,
                codes_at: 0,
                notices_at: 0,
                signup_at: 0,
                reset_at: 0,
                invites_at: 0,
                social_at: 0,
                mfa_at: 0,
            });
        });

        it('11. Adversarial protocol binding, negative mismatch rows, zero-leak 409s, invitation rollback/zombie resend, oauth-native separate email=null, and destroyed admin custody subject', async () =>
        {
            const db = getTestDb();
            const userRole = (await getRoleByName('user'))!;
            const adminRole = (await getRoleByName('admin'))!;
            const superadminRole = (await getRoleByName('superadmin'))!;

            // --- 11a. registerService protocol binding mismatch rows write NOTHING ---
            await sendVerificationCodeService({
                target: 'alice.bind@example.com',
                targetType: 'email',
                purpose: 'registration',
            });
            boss.send.mockClear();
            const [aliceRegCode] = await db.select().from(verificationCodes);
            const aliceRegVerified = await verifyCodeService({
                target: 'alice.bind@example.com',
                targetType: 'email',
                code: aliceRegCode!.code,
                purpose: 'registration',
            });

            const [{ count: subjectsBeforeMismatch }] = await db.execute<{ count: string }>(
                sql`SELECT count(*)::text AS count FROM spfn_custody.subject_values`,
            );

            // Mismatch 1: Alice's verificationToken presented with Bob's email -> refused, nothing written
            await expect(registerService({
                email: 'bob.bind@example.com',
                verificationToken: aliceRegVerified.verificationToken,
                password: PASSWORD,
                ...createDeviceMaterial('reg-mismatch-bob'),
            })).rejects.toBeInstanceOf(VerificationTokenTargetMismatchError);

            // Mismatch 2: Raw ed1:<hex> or val_e_* passed as email -> refused, nothing written
            const aliceDigestTarget = formatDigestTarget(aliceRegCode!.targetLookupDigest!);
            await expect(registerService({
                email: aliceDigestTarget,
                verificationToken: aliceRegVerified.verificationToken,
                password: PASSWORD,
                ...createDeviceMaterial('reg-mismatch-digest'),
            })).rejects.toBeInstanceOf(VerificationTokenTargetMismatchError);
            await expect(registerService({
                email: aliceRegCode!.target,
                verificationToken: aliceRegVerified.verificationToken,
                password: PASSWORD,
                ...createDeviceMaterial('reg-mismatch-token'),
            })).rejects.toBeInstanceOf(VerificationTokenTargetMismatchError);

            // Mismatch 3: email verificationToken presented with phone -> refused, nothing written
            await expect(registerService({
                phone: '+821077778888',
                verificationToken: aliceRegVerified.verificationToken,
                password: PASSWORD,
                ...createDeviceMaterial('reg-mismatch-phone'),
            })).rejects.toBeInstanceOf(VerificationTokenTargetMismatchError);

            expect(await db.select().from(users)).toHaveLength(0);
            const [{ count: subjectsAfterMismatch }] = await db.execute<{ count: string }>(
                sql`SELECT count(*)::text AS count FROM spfn_custody.subject_values`,
            );
            expect(Number(subjectsAfterMismatch)).toBe(Number(subjectsBeforeMismatch));

            // Matching registration still succeeds cleanly
            const aliceReg = await registerService({
                email: 'Alice.Bind@Example.com',
                verificationToken: aliceRegVerified.verificationToken,
                password: PASSWORD,
                ...createDeviceMaterial('reg-match-alice'),
            });
            expect(isEmailPiiToken(aliceReg.email)).toBe(true);

            // --- 11b. AccountAlreadyExistsError under identityPii NEVER leaks plaintext email ---
            await db.insert(verificationCodes).values({
                target: aliceRegCode!.target,
                targetType: 'email',
                targetLookupDigest: aliceRegCode!.targetLookupDigest,
                targetSubjectId: aliceRegCode!.targetSubjectId,
                code: '909090',
                purpose: 'registration',
                expiresAt: new Date(Date.now() + 300_000),
                attempts: 0,
            });
            const dupVerified = await verifyCodeService({
                target: 'alice.bind@example.com',
                targetType: 'email',
                code: '909090',
                purpose: 'registration',
            });

            let dupErr: unknown;
            try
            {
                await registerService({
                    email: 'alice.bind@example.com',
                    verificationToken: dupVerified.verificationToken,
                    password: PASSWORD,
                    ...createDeviceMaterial('reg-dup-alice'),
                });
            }
            catch (error)
            {
                dupErr = error;
            }
            expect(dupErr).toBeInstanceOf(AccountAlreadyExistsError);
            const serializedDupErr = JSON.stringify(dupErr);
            expect((dupErr as AccountAlreadyExistsError).details?.identifier).toBeUndefined();
            expect(serializedDupErr.toLowerCase()).not.toContain('alice.bind');
            expect(serializedDupErr).not.toContain('@');

            // --- 11c. cancelAccountDeletionService mismatch rows + happy-path spend & subject destruction ---
            const bobUser = await usersRepository.create({
                email: 'bob.cancel@example.com',
                passwordHash: (await hashPassword(PASSWORD)) as never,
                roleId: userRole.id,
                emailVerifiedAt: new Date(),
                passwordChangeRequired: false,
                status: 'active',
            });
            const aliceUserId = Number(aliceReg.userId);
            await requestAccountDeletionService(aliceUserId, { requestedBy: 'admin' });
            await requestAccountDeletionService(bobUser.id, { requestedBy: 'admin' });

            // Wrong purpose token ('registration') refused; state stays 'pending'
            await expect(cancelAccountDeletionService({
                email: 'alice.bind@example.com',
                verificationToken: dupVerified.verificationToken,
            })).rejects.toBeInstanceOf(VerificationTokenPurposeMismatchError);

            await sendVerificationCodeService({
                target: 'alice.bind@example.com',
                targetType: 'email',
                purpose: 'account_deletion',
            });
            boss.send.mockClear();
            const cancelCodeRows = await db
                .select()
                .from(verificationCodes)
                .where(eq(verificationCodes.purpose, 'account_deletion'));
            const aliceCancelCode = cancelCodeRows[0]!;
            const aliceCancelVerified = await verifyCodeService({
                target: 'alice.bind@example.com',
                targetType: 'email',
                code: aliceCancelCode.code,
                purpose: 'account_deletion',
            });

            // Alice's account_deletion token presented for Bob's pending account -> refused, Bob stays pending, code unspent!
            await expect(cancelAccountDeletionService({
                email: 'bob.cancel@example.com',
                verificationToken: aliceCancelVerified.verificationToken,
            })).rejects.toBeInstanceOf(VerificationTokenTargetMismatchError);
            expect((await usersRepository.findByIdOnPrimary(bobUser.id))!.deletion).toBe('pending');
            expect((await usersRepository.findByIdOnPrimary(aliceUserId))!.deletion).toBe('pending');

            // Happy-path cancel for Alice -> clears pending, spends code row once, AND destroys ephemeral code subject!
            const cancelled = await cancelAccountDeletionService({
                email: 'ALICE.BIND@EXAMPLE.COM',
                verificationToken: aliceCancelVerified.verificationToken,
            });
            expect(cancelled.userId).toBe(String(aliceUserId));
            expect((await usersRepository.findByIdOnPrimary(aliceUserId))!.deletion).toBeNull();

            const [destroyedCancelCodeSubject] = await db.execute<{ ciphertext: Buffer | null }>(
                sql`SELECT ciphertext FROM spfn_custody.subject_values WHERE subject_id = ${aliceCancelCode.targetSubjectId}`,
            );
            expect(destroyedCancelCodeSubject?.ciphertext).toBeNull();

            // Replaying spent verificationToken is refused with InvalidVerificationTokenError
            await requestAccountDeletionService(aliceUserId, { requestedBy: 'admin' });
            await expect(cancelAccountDeletionService({
                email: 'alice.bind@example.com',
                verificationToken: aliceCancelVerified.verificationToken,
            })).rejects.toBeInstanceOf(InvalidVerificationTokenError);
            expect((await usersRepository.findByIdOnPrimary(aliceUserId))!.deletion).toBe('pending');

            // --- 11d. Invitation zombie resend refusal & transactional deleteInvitation rollback ---
            configureChannels({ invitations: true });
            const inviter = await usersRepository.create({
                email: 'inviter.chief@corp.example.com',
                passwordHash: (await hashPassword(PASSWORD)) as never,
                roleId: superadminRole.id,
                emailVerifiedAt: new Date(),
                passwordChangeRequired: false,
                status: 'active',
            });

            const expiredInvite = await createInvitation({
                email: 'zombie.invite@corp.example.com',
                roleId: userRole.id,
                invitedBy: inviter.id,
            });
            await db.update(userInvitations)
                .set({ status: 'expired', expiresAt: new Date(Date.now() - 60_000) })
                .where(eq(userInvitations.id, expiredInvite.invitation.id));
            await port.destroyAccountSubject(expiredInvite.invitation.emailSubjectId!);

            await expect(resendInvitation({
                id: expiredInvite.invitation.id,
                resentBy: inviter.id,
            })).rejects.toBeInstanceOf(InvitationNoLongerValidError);
            const [stillExpired] = await db
                .select()
                .from(userInvitations)
                .where(eq(userInvitations.id, expiredInvite.invitation.id));
            expect(stillExpired!.status).toBe('expired');

            const rollbackInvite = await createInvitation({
                email: 'atomic.delete@corp.example.com',
                roleId: userRole.id,
                invitedBy: inviter.id,
            });
            const destroyFault = new Error('Simulated KMS outage during deleteInvitation');
            configureIdentityPii({
                port: {
                    ...port,
                    destroyAccountSubject: async () =>
                    {
                        throw destroyFault;
                    },
                },
                strictTokenOnly: true,
                autoBackfillOnBoot: false,
            });
            try
            {
                await expect(deleteInvitation(rollbackInvite.invitation.id)).rejects.toBe(destroyFault);
            }
            finally
            {
                configureIdentityPii({
                    port,
                    strictTokenOnly: true,
                    autoBackfillOnBoot: false,
                });
            }

            const [rolledBackInvite] = await db
                .select()
                .from(userInvitations)
                .where(eq(userInvitations.id, rollbackInvite.invitation.id));
            expect(rolledBackInvite).toBeDefined();

            // --- 11e. oauthNativeService with oauthEmailMatch: 'separate' (account.email === null) ---
            configureAuth({ oauthEmailMatch: 'separate' });
            await usersRepository.create({
                email: 'shared.separate@example.com',
                passwordHash: (await hashPassword(PASSWORD)) as never,
                roleId: userRole.id,
                emailVerifiedAt: new Date(),
                passwordChangeRequired: false,
                status: 'active',
            });
            oauthIdentities.set('native-separate-verified', {
                providerUserId: 'kakao-separate-77',
                email: 'Shared.Separate@Example.com',
                emailVerified: true,
                name: 'Separate Social User',
            });

            const registerEvents: unknown[] = [];
            const unsubRegister = authRegisterEvent.subscribe((payload) =>
            {
                registerEvents.push(payload);
            });
            try
            {
                const sepDev = createDeviceMaterial('native-sep');
                const sepRes = await oauthNativeService({
                    provider: 'kakao',
                    idToken: 'native-separate-verified',
                    nonce: sepDev.fingerprint,
                    ...sepDev,
                });
                expect(sepRes.mfaRequired).toBe(false);
                const sepUser = await usersRepository.findByIdOnPrimary(Number(sepRes.userId));
                expect(sepUser!.email).toBeNull();
                expect(registerEvents).toHaveLength(1);
                expect((registerEvents[0] as { email?: string }).email).toBeUndefined();
                expect(JSON.stringify(registerEvents)).not.toContain('shared.separate');
                expect(JSON.stringify(registerEvents)).not.toContain('Shared.Separate');
            }
            finally
            {
                unsubRegister();
            }

            // --- 11f. SPFN_AUTH_ROLE_EMAIL_DOMAINS when admin's custody subject was destroyed ---
            const destroyedAdmin = await usersRepository.create({
                email: 'former.admin@corp.example.com',
                passwordHash: (await hashPassword(PASSWORD)) as never,
                roleId: adminRole.id,
                emailVerifiedAt: new Date(),
                passwordChangeRequired: false,
                status: 'active',
            });
            process.env.SPFN_AUTH_ROLE_EMAIL_DOMAINS = 'admin=corp.example.com';
            await port.destroyAccountSubject(destroyedAdmin.emailSubjectId!);

            const destroyedAdminWithRole = (await usersRepository.findByIdWithRoleOnPrimary(destroyedAdmin.id))!;
            expect((await resolveRoleInForce(destroyedAdminWithRole))?.name).toBe('user');
            expect(await listRoleEmailDomainViolations()).toContainEqual({
                userId: destroyedAdmin.id,
                roleName: 'admin',
                reason: 'no_email',
            });
        });
    },
);
