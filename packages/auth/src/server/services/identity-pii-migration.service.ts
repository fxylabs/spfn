/**
 * @spfn/auth - Stage 2 Online Email PII Backfill & Stage 3 Zero-Plaintext Verifier (#523)
 *
 * Migrates legacy plaintext email columns across all 8 email-bearing `spfn_auth`
 * tables (`users`, `verification_codes`, `account_exists_notices`,
 * `signup_link_tokens`, `password_reset_tokens`, `user_invitations`,
 * `user_social_accounts`, `mfa_challenges`) to opaque `val_e_*` custody tokens
 * and keyed lookup digests in bounded batches without downtime.
 *
 * Safety invariants:
 * - Case-insensitive duplicate conflict groups on `spfn_auth.users` are isolated
 *   and reported by `userIds` ONLY (never logging email addresses) instead of
 *   crashing with `23505`.
 * - Synthetic `deleted-*@deleted.invalid` placeholders on anonymized rows
 *   (`deletion = 'deleted'`) are scrubbed to `NULL` without creating custody subjects.
 * - All writes to `CREDENTIAL_TABLES` go through `AccountStateRepository`
 *   subclasses (`usersRepository`, `socialAccountsRepository`,
 *   `passwordResetTokensRepository`, `mfaChallengesRepository`).
 * - Completion marker `'auth:identity_pii_email_backfill' = 'done'` is written to
 *   `spfn_auth.auth_metadata` only when 0 conflicts and 0 remaining plaintext or
 *   missing-digest rows remain across all 8 tables.
 */

import { runInTransaction } from '@spfn/core/db';
import { optionKeys, readOptions } from '@spfn/core/options';

import { normalizeEmail } from '../helpers/email';
import {
    assertValidBackfillBatchSize,
    formatDigestTarget,
    getIdentityPiiConfig,
    isEmailPiiToken,
    PlaintextEmailDisallowedError,
    safeLookupDigestForAuthEmail,
    type IdentityPiiPort,
} from '../lib/identity-pii';
import { isUniqueViolation } from '../lib/unique-violation';
import { authLogger } from '../logger';
import {
    accountExistsNoticesRepository,
    authMetadataRepository,
    invitationsRepository,
    mfaChallengesRepository,
    passwordResetTokensRepository,
    signupLinkTokensRepository,
    socialAccountsRepository,
    usersRepository,
    verificationCodesRepository,
} from '../repositories';

export const IDENTITY_PII_EMAIL_BACKFILL_METADATA_KEY = 'auth:identity_pii_email_backfill';

export interface BackfillIdentityPiiEmailsOptions
{
    /** Bounded batch size per query (integer 1..1000). Defaults to `identityPii.backfillBatchSize` (100). */
    batchSize?: number;
    /** Run even when `auth_metadata` already records `'auth:identity_pii_email_backfill' = 'done'`. */
    force?: boolean;
}

export interface IdentityPiiBackfillResult
{
    completed: boolean;
    alreadyCompleted: boolean;
    scrubbedDeletedUsers: number;
    tokenizedByTable: {
        users: number;
        verification_codes: number;
        account_exists_notices: number;
        signup_link_tokens: number;
        password_reset_tokens: number;
        user_invitations: number;
        user_social_accounts: number;
        mfa_challenges: number;
    };
    conflicts: number[][];
}

export interface IdentityPiiZeroPlaintextReport
{
    ok: boolean;
    remainingPlaintextByTable: Record<string, number>;
    missingDigestsByTable: Record<string, number>;
}

const BACKFILL_OPTIONS = optionKeys<BackfillIdentityPiiEmailsOptions>({
    batchSize: true,
    force: true,
});

function createZeroTokenizedCounts(): IdentityPiiBackfillResult['tokenizedByTable']
{
    return {
        users: 0,
        verification_codes: 0,
        account_exists_notices: 0,
        signup_link_tokens: 0,
        password_reset_tokens: 0,
        user_invitations: 0,
        user_social_accounts: 0,
        mfa_challenges: 0,
    };
}

function mergeConflictGroup(groups: number[][], incomingIds: readonly number[]): void
{
    const uniqueIncoming = [...new Set(incomingIds)].sort((a, b) => a - b);
    if (uniqueIncoming.length < 2)
    {
        return;
    }

    const overlappingIndex = groups.findIndex(group => group.some(id => uniqueIncoming.includes(id)));
    if (overlappingIndex === -1)
    {
        groups.push(uniqueIncoming);

        return;
    }

    const merged = [...new Set([...groups[overlappingIndex]!, ...uniqueIncoming])].sort((a, b) => a - b);
    groups[overlappingIndex] = merged;
}

const BACKFILL_VERIFICATION_TOKEN_BUFFER_MS = 15 * 60_000;

class StaleBackfillRowError extends Error
{
    constructor()
    {
        super('Backfill target row changed or vanished before conditional update');
        this.name = 'StaleBackfillRowError';
    }
}

async function runBackfillRow(work: () => Promise<boolean>): Promise<boolean>
{
    try
    {
        return await runInTransaction(work, { context: 'auth:identity-pii-backfill-row' });
    }
    catch (error)
    {
        if (error instanceof StaleBackfillRowError)
        {
            return false;
        }
        throw error;
    }
}

async function backfillUserScopedChildRow(params: {
    port: IdentityPiiPort;
    userId: number;
    rawEmail: string;
    scrubDeletedUserRows: (userId: number) => Promise<number>;
    writeChild: (emailToken: string) => Promise<boolean>;
}): Promise<boolean>
{
    const { port, userId, rawEmail, scrubDeletedUserRows, writeChild } = params;
    const normalized = normalizeEmail(rawEmail);
    const precomputedDigest = await safeLookupDigestForAuthEmail(normalized);

    return await runBackfillRow(async () =>
    {
        // Canonical lock order: users (FOR NO KEY UPDATE) -> custody:subject:<subjectId>
        const lockedUser = await usersRepository.lockAccount(userId);
        if (!lockedUser)
        {
            return false;
        }

        if (lockedUser.deletion === 'deleted')
        {
            await scrubDeletedUserRows(userId);

            return false;
        }

        let emailToken: string;
        if (
            isEmailPiiToken(lockedUser.email)
            && lockedUser.emailLookupDigest
            && precomputedDigest
            && Buffer.compare(lockedUser.emailLookupDigest, precomputedDigest) === 0
        )
        {
            emailToken = lockedUser.email;
        }
        else
        {
            const protectedEmail = await port.protectAccountEmail({
                email: normalized,
                subjectId: lockedUser.emailSubjectId ?? undefined,
            });
            if (!isEmailPiiToken(protectedEmail.emailToken))
            {
                throw new PlaintextEmailDisallowedError();
            }

            if (!lockedUser.emailSubjectId)
            {
                await usersRepository.setEmailSubjectIdIfNull(lockedUser.id, protectedEmail.subjectId);
            }

            emailToken = protectedEmail.emailToken;
        }

        const wrote = await writeChild(emailToken);
        if (!wrote)
        {
            throw new StaleBackfillRowError();
        }

        return true;
    });
}

/**
 * Verify that zero plaintext email addresses and zero missing lookup digests
 * remain across all 8 email-bearing `spfn_auth` tables.
 *
 * Safe to call at any stage; returns aggregate integer counts only (zero PII).
 */
export async function verifyIdentityPiiZeroPlaintext(): Promise<IdentityPiiZeroPlaintextReport>
{
    const [
        usersCounts,
        verificationCodesCounts,
        accountExistsPlaintext,
        signupLinksCounts,
        passwordResetPlaintext,
        invitationsCounts,
        socialAccountsPlaintext,
        mfaChallengesPlaintext,
    ] = await Promise.all([
        usersRepository.countIdentityPiiEmailViolations(),
        verificationCodesRepository.countIdentityPiiEmailViolations(),
        accountExistsNoticesRepository.countPlaintextEmailTargets(),
        signupLinkTokensRepository.countIdentityPiiEmailViolations(),
        passwordResetTokensRepository.countPlaintextEmails(),
        invitationsRepository.countIdentityPiiEmailViolations(),
        socialAccountsRepository.countPlaintextProviderEmails(),
        mfaChallengesRepository.countPlaintextLoginEventEmails(),
    ]);

    const remainingPlaintextByTable: Record<string, number> = {
        users: usersCounts.plaintext,
        verification_codes: verificationCodesCounts.plaintext,
        account_exists_notices: accountExistsPlaintext,
        signup_link_tokens: signupLinksCounts.plaintext,
        password_reset_tokens: passwordResetPlaintext,
        user_invitations: invitationsCounts.plaintext,
        user_social_accounts: socialAccountsPlaintext,
        mfa_challenges: mfaChallengesPlaintext,
    };

    const missingDigestsByTable: Record<string, number> = {
        users: usersCounts.missingDigests,
        verification_codes: verificationCodesCounts.missingDigests,
        signup_link_tokens: signupLinksCounts.missingDigests,
        user_invitations: invitationsCounts.missingDigests,
    };

    const ok = Object.values(remainingPlaintextByTable).every(count => count === 0)
        && Object.values(missingDigestsByTable).every(count => count === 0);

    return {
        ok,
        remainingPlaintextByTable,
        missingDigestsByTable,
    };
}

/**
 * Stage 2 online idempotent backfill of legacy plaintext emails across all 8
 * email-bearing `spfn_auth` tables.
 */
export async function backfillIdentityPiiEmails(
    options: BackfillIdentityPiiEmailsOptions = {},
): Promise<IdentityPiiBackfillResult>
{
    const read = readOptions<BackfillIdentityPiiEmailsOptions>('backfillIdentityPiiEmails', options, BACKFILL_OPTIONS);

    const piiConfig = getIdentityPiiConfig();
    if (!piiConfig)
    {
        throw new Error('backfillIdentityPiiEmails requires identityPii to be configured.');
    }

    if (read.force !== undefined && typeof read.force !== 'boolean')
    {
        throw new TypeError(`backfillIdentityPiiEmails.force must be a boolean, received ${typeof read.force}.`);
    }

    const batchSize = read.batchSize === undefined
        ? piiConfig.backfillBatchSize
        : assertValidBackfillBatchSize(read.batchSize, 'backfillIdentityPiiEmails.batchSize');
    const force = read.force ?? false;

    if (!force && (await authMetadataRepository.get(IDENTITY_PII_EMAIL_BACKFILL_METADATA_KEY)) === 'done')
    {
        return {
            completed: true,
            alreadyCompleted: true,
            scrubbedDeletedUsers: 0,
            tokenizedByTable: createZeroTokenizedCounts(),
            conflicts: [],
        };
    }

    const { port } = piiConfig;
    const tokenizedByTable = createZeroTokenizedCounts();

    // 1. Scrub synthetic `deleted-*@deleted.invalid` on `deletion = 'deleted'` rows without creating custody subjects.
    let scrubbedDeletedUsers = await usersRepository.scrubDeletedSyntheticEmails(batchSize);

    // 2. Isolate case-insensitive conflicts on `spfn_auth.users` and tokenize non-conflicting rows.
    const conflicts: number[][] = [];
    for (const group of await usersRepository.findPlaintextEmailConflictGroups())
    {
        mergeConflictGroup(conflicts, group);
    }
    const excludedUserIds = new Set<number>(conflicts.flat());

    {
        let afterId = 0;
        for (;;)
        {
            const batch = await usersRepository.findUnbackfilledEmailBatch([...excludedUserIds], batchSize, afterId);
            if (batch.length === 0)
            {
                break;
            }

            for (const row of batch)
            {
                afterId = row.id;

                let precomputedDigest: Buffer | null = null;
                if (isEmailPiiToken(row.email))
                {
                    const opened = await port.openAccountEmailForSend(row.email, { recordSend: false });
                    if (!opened)
                    {
                        continue;
                    }
                    precomputedDigest = await port.lookupDigestForAuthEmail(opened);
                }
                else
                {
                    precomputedDigest = await safeLookupDigestForAuthEmail(normalizeEmail(row.email));
                    if (!precomputedDigest)
                    {
                        continue;
                    }
                }

                let activeDigest: Buffer | null = precomputedDigest;
                try
                {
                    const outcome = await runInTransaction(async (): Promise<'tokenized' | 'scrubbed' | 'conflict' | 'skipped'> =>
                    {
                        // Canonical lock order: users (FOR NO KEY UPDATE) -> digest advisory lock -> custody:subject
                        const locked = await usersRepository.lockAccount(row.id);
                        if (!locked || !locked.email)
                        {
                            return 'skipped';
                        }

                        if (locked.deletion === 'deleted')
                        {
                            await usersRepository.updateById(row.id, {
                                email: null,
                                emailLookupDigest: null,
                                emailSubjectId: null,
                            });

                            return 'scrubbed';
                        }

                        if (isEmailPiiToken(locked.email) && locked.emailLookupDigest !== null)
                        {
                            return 'skipped';
                        }

                        let currentDigest: Buffer | null = precomputedDigest;
                        if (locked.email !== row.email)
                        {
                            if (isEmailPiiToken(locked.email))
                            {
                                const opened = await port.openAccountEmailForSend(locked.email, { recordSend: false });
                                if (!opened)
                                {
                                    return 'skipped';
                                }
                                currentDigest = await port.lookupDigestForAuthEmail(opened);
                            }
                            else
                            {
                                currentDigest = await safeLookupDigestForAuthEmail(normalizeEmail(locked.email));
                                if (!currentDigest)
                                {
                                    return 'skipped';
                                }
                            }
                        }

                        activeDigest = currentDigest;
                        await usersRepository.acquireEmailDigestAdvisoryLock(currentDigest);

                        const existingHolders = await usersRepository.findHolderIdsByLookupDigest(currentDigest);
                        if (existingHolders.some(holderId => holderId !== row.id))
                        {
                            mergeConflictGroup(conflicts, [...existingHolders, row.id]);
                            excludedUserIds.add(row.id);

                            return 'conflict';
                        }

                        if (isEmailPiiToken(locked.email))
                        {
                            const wrote = await usersRepository.backfillProtectedEmailRow(
                                row.id,
                                locked.email,
                                locked.email,
                                currentDigest,
                                locked.emailSubjectId ?? '',
                            );
                            if (!wrote)
                            {
                                throw new StaleBackfillRowError();
                            }

                            return 'tokenized';
                        }

                        const protectedEmail = await port.protectAccountEmail({
                            email: normalizeEmail(locked.email),
                            subjectId: locked.emailSubjectId ?? undefined,
                        });
                        if (!isEmailPiiToken(protectedEmail.emailToken))
                        {
                            throw new PlaintextEmailDisallowedError();
                        }

                        activeDigest = protectedEmail.lookupDigest;
                        const wrote = await usersRepository.backfillProtectedEmailRow(
                            row.id,
                            locked.email,
                            protectedEmail.emailToken,
                            protectedEmail.lookupDigest,
                            protectedEmail.subjectId,
                        );
                        if (!wrote)
                        {
                            throw new StaleBackfillRowError();
                        }

                        return 'tokenized';
                    }, { context: 'auth:identity-pii-backfill-user' });

                    if (outcome === 'tokenized')
                    {
                        tokenizedByTable.users += 1;
                    }
                    else if (outcome === 'scrubbed')
                    {
                        scrubbedDeletedUsers += 1;
                    }
                }
                catch (error)
                {
                    if (error instanceof StaleBackfillRowError)
                    {
                        continue;
                    }
                    if (isUniqueViolation(error) && activeDigest)
                    {
                        const holders = await usersRepository.findHolderIdsByLookupDigest(activeDigest);
                        mergeConflictGroup(conflicts, [...holders, row.id]);
                        excludedUserIds.add(row.id);
                        continue;
                    }
                    throw error;
                }
            }
        }
    }

    if (conflicts.length > 0)
    {
        // Log user IDs ONLY — never include email addresses in log messages or metadata.
        authLogger.service.warn(
            `${conflicts.length} email conflict group(s) on spfn_auth.users share a folded email address `
            + 'and were skipped during identity PII backfill until resolved.',
            { conflictingUserIds: conflicts },
        );
    }

    // 3. `user_social_accounts.provider_email` (under owning user's lock and `email_subject_id`).
    {
        let afterId = 0;
        for (;;)
        {
            const batch = await socialAccountsRepository.findPlaintextProviderEmailBatch(batchSize, afterId);
            if (batch.length === 0)
            {
                break;
            }

            for (const row of batch)
            {
                afterId = row.id;
                const wrote = await backfillUserScopedChildRow({
                    port,
                    userId: row.userId,
                    rawEmail: row.providerEmail,
                    scrubDeletedUserRows: userId => socialAccountsRepository.deleteAllByUserId(userId),
                    writeChild: emailToken => socialAccountsRepository.backfillProviderEmail(
                        row.id,
                        row.userId,
                        row.providerEmail,
                        emailToken,
                    ),
                });
                if (wrote)
                {
                    tokenizedByTable.user_social_accounts += 1;
                }
            }
        }
    }

    // 4. `password_reset_tokens.email` (reusing `user.email` token when matching, else under `user.email_subject_id`).
    {
        let afterId = 0;
        for (;;)
        {
            const batch = await passwordResetTokensRepository.findPlaintextEmailBatch(batchSize, afterId);
            if (batch.length === 0)
            {
                break;
            }

            for (const row of batch)
            {
                afterId = row.id;
                const wrote = await backfillUserScopedChildRow({
                    port,
                    userId: row.userId,
                    rawEmail: row.email,
                    scrubDeletedUserRows: userId => passwordResetTokensRepository.deleteAllByUserId(userId),
                    writeChild: emailToken => passwordResetTokensRepository.backfillTokenizedEmail(
                        row.id,
                        row.userId,
                        row.email,
                        emailToken,
                    ),
                });
                if (wrote)
                {
                    tokenizedByTable.password_reset_tokens += 1;
                }
            }
        }
    }

    // 5. `signup_link_tokens.email` (ephemeral custody subject with retentionUntil, atomic per row).
    {
        let afterId = 0;
        for (;;)
        {
            const batch = await signupLinkTokensRepository.findPlaintextEmailBatch(batchSize, afterId);
            if (batch.length === 0)
            {
                break;
            }

            for (const row of batch)
            {
                afterId = row.id;
                const wrote = await runBackfillRow(async () =>
                {
                    const locked = await signupLinkTokensRepository.lockRowForBackfill(row.id);
                    if (!locked || (isEmailPiiToken(locked.email) && locked.emailLookupDigest !== null))
                    {
                        return false;
                    }

                    if (isEmailPiiToken(locked.email))
                    {
                        const opened = await port.openAccountEmailForSend(locked.email, { recordSend: false });
                        if (!opened)
                        {
                            return false;
                        }
                        const lookupDigest = await port.lookupDigestForAuthEmail(opened);
                        const updated = await signupLinkTokensRepository.backfillTokenizedEmail(
                            row.id,
                            locked.email,
                            locked.email,
                            lookupDigest,
                            locked.emailSubjectId ?? '',
                        );
                        if (!updated)
                        {
                            throw new StaleBackfillRowError();
                        }

                        return true;
                    }

                    const retentionUntil = locked.setupExpiresAt && locked.setupExpiresAt > locked.expiresAt
                        ? locked.setupExpiresAt
                        : locked.expiresAt;
                    const protectedEmail = await port.protectAccountEmail({
                        email: normalizeEmail(locked.email),
                        subjectId: locked.emailSubjectId ?? undefined,
                        retentionUntil,
                    });
                    if (!isEmailPiiToken(protectedEmail.emailToken))
                    {
                        throw new PlaintextEmailDisallowedError();
                    }

                    const updated = await signupLinkTokensRepository.backfillTokenizedEmail(
                        row.id,
                        locked.email,
                        protectedEmail.emailToken,
                        protectedEmail.lookupDigest,
                        protectedEmail.subjectId,
                    );
                    if (!updated)
                    {
                        throw new StaleBackfillRowError();
                    }

                    return true;
                });
                if (wrote)
                {
                    tokenizedByTable.signup_link_tokens += 1;
                }
            }
        }
    }

    // 6. `user_invitations.email` (ephemeral custody subject with retentionUntil = expiresAt, atomic per row).
    {
        let afterId = 0;
        for (;;)
        {
            const batch = await invitationsRepository.findPlaintextEmailBatch(batchSize, afterId);
            if (batch.length === 0)
            {
                break;
            }

            for (const row of batch)
            {
                afterId = row.id;
                const wrote = await runBackfillRow(async () =>
                {
                    const locked = await invitationsRepository.lockRowForBackfill(row.id);
                    if (!locked || (isEmailPiiToken(locked.email) && locked.emailLookupDigest !== null))
                    {
                        return false;
                    }

                    if (isEmailPiiToken(locked.email))
                    {
                        const opened = await port.openAccountEmailForSend(locked.email, { recordSend: false });
                        if (!opened)
                        {
                            return false;
                        }
                        const lookupDigest = await port.lookupDigestForAuthEmail(opened);
                        const updated = await invitationsRepository.backfillTokenizedEmail(
                            row.id,
                            locked.email,
                            locked.email,
                            lookupDigest,
                            locked.emailSubjectId ?? '',
                        );
                        if (!updated)
                        {
                            throw new StaleBackfillRowError();
                        }

                        return true;
                    }

                    const protectedEmail = await port.protectAccountEmail({
                        email: normalizeEmail(locked.email),
                        subjectId: locked.emailSubjectId ?? undefined,
                        retentionUntil: locked.expiresAt,
                    });
                    if (!isEmailPiiToken(protectedEmail.emailToken))
                    {
                        throw new PlaintextEmailDisallowedError();
                    }

                    const updated = await invitationsRepository.backfillTokenizedEmail(
                        row.id,
                        locked.email,
                        protectedEmail.emailToken,
                        protectedEmail.lookupDigest,
                        protectedEmail.subjectId,
                    );
                    if (!updated)
                    {
                        throw new StaleBackfillRowError();
                    }

                    return true;
                });
                if (wrote)
                {
                    tokenizedByTable.user_invitations += 1;
                }
            }
        }
    }

    // 7. `verification_codes.target` (`target_type = 'email'`, atomic per row).
    {
        let afterId = 0;
        for (;;)
        {
            const batch = await verificationCodesRepository.findPlaintextEmailBatch(batchSize, afterId);
            if (batch.length === 0)
            {
                break;
            }

            for (const row of batch)
            {
                afterId = row.id;
                const wrote = await runBackfillRow(async () =>
                {
                    const locked = await verificationCodesRepository.lockRowForBackfill(row.id);
                    if (
                        !locked
                        || locked.targetType !== 'email'
                        || (isEmailPiiToken(locked.target) && locked.targetLookupDigest !== null)
                    )
                    {
                        return false;
                    }

                    if (isEmailPiiToken(locked.target))
                    {
                        const opened = await port.openAccountEmailForSend(locked.target, { recordSend: false });
                        if (!opened)
                        {
                            return false;
                        }
                        const lookupDigest = await port.lookupDigestForAuthEmail(opened);
                        const updated = await verificationCodesRepository.backfillTokenizedTarget(
                            row.id,
                            locked.target,
                            locked.target,
                            lookupDigest,
                            locked.targetSubjectId ?? '',
                        );
                        if (!updated)
                        {
                            throw new StaleBackfillRowError();
                        }

                        return true;
                    }

                    const protectedEmail = await port.protectAccountEmail({
                        email: normalizeEmail(locked.target),
                        subjectId: locked.targetSubjectId ?? undefined,
                        retentionUntil: new Date(locked.expiresAt.getTime() + BACKFILL_VERIFICATION_TOKEN_BUFFER_MS),
                    });
                    if (!isEmailPiiToken(protectedEmail.emailToken))
                    {
                        throw new PlaintextEmailDisallowedError();
                    }

                    const updated = await verificationCodesRepository.backfillTokenizedTarget(
                        row.id,
                        locked.target,
                        protectedEmail.emailToken,
                        protectedEmail.lookupDigest,
                        protectedEmail.subjectId,
                    );
                    if (!updated)
                    {
                        throw new StaleBackfillRowError();
                    }

                    return true;
                });
                if (wrote)
                {
                    tokenizedByTable.verification_codes += 1;
                }
            }
        }
    }

    // 8. `account_exists_notices.target` containing `'@'` -> `'ed1:' + lookupDigest.toString('hex')` (merging GREATEST(sent_at)).
    for (;;)
    {
        const batch = await accountExistsNoticesRepository.findPlaintextEmailBatch(batchSize);
        if (batch.length === 0)
        {
            break;
        }

        let progressed = false;
        for (const row of batch)
        {
            const lookupDigest = await safeLookupDigestForAuthEmail(row.target);
            if (!lookupDigest)
            {
                await accountExistsNoticesRepository.deleteByTarget(row.target);
                progressed = true;
                continue;
            }

            const digestTarget = formatDigestTarget(lookupDigest);
            const migrated = await accountExistsNoticesRepository.migratePlaintextToDigestTarget(
                row.target,
                digestTarget,
                row.sentAt,
            );
            if (migrated)
            {
                tokenizedByTable.account_exists_notices += 1;
            }
            progressed = true;
        }

        if (!progressed)
        {
            break;
        }
    }

    // 9. `mfa_challenges.login_event` JSONB (`login_event->>'email'` -> `val_e_*`).
    {
        let afterId = 0;
        for (;;)
        {
            const batch = await mfaChallengesRepository.findPlaintextLoginEventBatch(batchSize, afterId);
            if (batch.length === 0)
            {
                break;
            }

            for (const row of batch)
            {
                afterId = row.id;
                const wrote = await backfillUserScopedChildRow({
                    port,
                    userId: row.userId,
                    rawEmail: row.email,
                    scrubDeletedUserRows: userId => mfaChallengesRepository.deleteAllByUserId(userId),
                    writeChild: emailToken => mfaChallengesRepository.backfillLoginEventEmail(
                        row.id,
                        row.userId,
                        row.email,
                        emailToken,
                    ),
                });
                if (wrote)
                {
                    tokenizedByTable.mfa_challenges += 1;
                }
            }
        }
    }

    // 10. Mark completion only when 0 conflicts and 0 remaining plaintext / missing-digest rows exist across all 8 tables.
    const verification = await verifyIdentityPiiZeroPlaintext();
    const completed = conflicts.length === 0 && verification.ok;

    if (completed)
    {
        await authMetadataRepository.set(IDENTITY_PII_EMAIL_BACKFILL_METADATA_KEY, 'done');
    }

    return {
        completed,
        alreadyCompleted: false,
        scrubbedDeletedUsers,
        tokenizedByTable,
        conflicts,
    };
}
