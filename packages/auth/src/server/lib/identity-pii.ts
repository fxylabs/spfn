/**
 * @spfn/auth - Zero-Dependency Identity PII Port & Runtime Helpers (#523)
 *
 * Allows an external personal-data custody adapter (such as `@spfn/custody/auth`'s
 * `createCustodyAuthAdapter`) to tokenize account emails into opaque `val_e_*`
 * tokens and keyed HMAC lookup digests without adding any runtime or peer
 * dependency on `@spfn/custody`.
 *
 * Supports a 3-stage zero-downtime migration:
 * - Stage 1 (`strictTokenOnly: false`): dual-read (digest + legacy plaintext
 *   fallback where `lookup_digest IS NULL`), token-write on all new/updated rows.
 * - Stage 2 (`autoBackfillOnBoot: true` / `backfillIdentityPiiEmails`): online
 *   batched tokenization across all 8 email-bearing `spfn_auth` tables.
 * - Stage 3 (`strictTokenOnly: true`): zero legacy plaintext fallback queries;
 *   any non-token stored email is refused without quoting its value.
 */

import { createHash } from 'node:crypto';
import { NotFoundError, ValidationError } from '@spfn/core/errors';
import { optionKeys, readOptions } from '@spfn/core/options';
import { normalizeEmail } from '../helpers/email';

/**
 * Caller identity recorded on custody access audit logs.
 * Structurally matches `@spfn/custody`'s `Accessor` byte-for-byte.
 */
export interface IdentityPiiAccessor
{
    actorId?: string | null;
    userId?: number | string | null;
    sessionKeyId?: string | null;
    address?: string | null;
}

/**
 * Zero-dependency port for account email tokenization, keyed lookup digests,
 * outbound-send opening, and subject destruction.
 *
 * Structurally matches `@spfn/custody/auth`'s `IdentityPiiPort` (`createCustodyAuthAdapter`)
 * byte-for-byte.
 */
export interface IdentityPiiPort
{
    formatUserActorId(userId: number | string): string;
    parseUserActorId(actorId: string | null | undefined): string | null;
    lookupDigestForAuthEmail(email: string): Promise<Buffer>;
    protectAccountEmail(input: {
        email: string;
        subjectId?: string;
        accessor?: IdentityPiiAccessor;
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
            accessor?: IdentityPiiAccessor;
            reason?: string;
        },
    ): Promise<string | null>;
    destroyAccountSubject(
        subjectId: string,
        accessor?: IdentityPiiAccessor,
        options?: { reason?: string },
    ): Promise<{ destructionRecordId: number; destroyedTokens: string[] }>;
}

export interface IdentityPiiConfig
{
    port: IdentityPiiPort;
    /** Stage 3 cutover: disables legacy plaintext fallback queries and refuses non-token stored emails. Default false. */
    strictTokenOnly?: boolean;
    /** Stage 2 online backfill in afterInfrastructure when identityPii is configured. Default true. */
    autoBackfillOnBoot?: boolean;
    /** Batch size for online backfill (1..1000, default 100); throws RangeError at config time if out of range. */
    backfillBatchSize?: number;
}

export type IdentityPiiOption = IdentityPiiPort | IdentityPiiConfig;

export interface ResolvedIdentityPiiConfig
{
    readonly port: IdentityPiiPort;
    readonly strictTokenOnly: boolean;
    readonly autoBackfillOnBoot: boolean;
    readonly backfillBatchSize: number;
}

export const DEFAULT_IDENTITY_PII_BACKFILL_BATCH_SIZE = 100;
export const MIN_IDENTITY_PII_BACKFILL_BATCH_SIZE = 1;
export const MAX_IDENTITY_PII_BACKFILL_BATCH_SIZE = 1000;

export const EMAIL_DIGEST_TARGET_PREFIX = 'ed1:';

const EMAIL_PII_TOKEN_RE = /^val_e_[0-9a-hjkmnp-tv-z]{26}$/;
const EMAIL_DIGEST_TARGET_RE = /^ed1:[0-9a-f]{64}$/;
const SAFE_LOOKUP_EMAIL_RE = /^[^\s@\u0000]+@[^\s@\u0000]+\.[^\s@\u0000]+$/;

const PORT_METHOD_NAMES = [
    'formatUserActorId',
    'parseUserActorId',
    'lookupDigestForAuthEmail',
    'protectAccountEmail',
    'openAccountEmailForSend',
    'destroyAccountSubject',
] as const;

const PORT_METHOD_SET = new Set<PropertyKey>(PORT_METHOD_NAMES);

const IDENTITY_PII_CONFIG_OPTIONS = optionKeys<IdentityPiiConfig>({
    port: true,
    strictTokenOnly: true,
    autoBackfillOnBoot: true,
    backfillBatchSize: true,
});

/**
 * Thrown when `strictTokenOnly` is enabled and a stored email value is not an
 * `IdentityPiiPort` token (`val_e_*`). Never quotes or embeds the stored value.
 */
export class PlaintextEmailDisallowedError extends Error
{
    constructor(message = 'Stored email is not an identity PII token while strictTokenOnly is enabled')
    {
        super(message);
        this.name = 'PlaintextEmailDisallowedError';
    }
}

let activeConfig: ResolvedIdentityPiiConfig | null = null;

function hasAllPortMethods(candidate: unknown): candidate is IdentityPiiPort
{
    if (typeof candidate !== 'object' || candidate === null)
    {
        return false;
    }

    const record = candidate as Record<string, unknown>;

    return PORT_METHOD_NAMES.every(method => typeof record[method] === 'function');
}

function isDirectIdentityPiiPort(option: unknown): option is IdentityPiiPort
{
    if (typeof option !== 'object' || option === null || 'port' in option || !hasAllPortMethods(option))
    {
        return false;
    }

    const proto = Object.getPrototypeOf(option);
    if (proto === null || proto === Object.prototype)
    {
        return Reflect.ownKeys(option).every(key => PORT_METHOD_SET.has(key));
    }

    return true;
}

export function assertValidBackfillBatchSize(batchSize: number, label = 'identityPii.backfillBatchSize'): number
{
    if (
        typeof batchSize !== 'number'
        || !Number.isInteger(batchSize)
        || batchSize < MIN_IDENTITY_PII_BACKFILL_BATCH_SIZE
        || batchSize > MAX_IDENTITY_PII_BACKFILL_BATCH_SIZE
    )
    {
        throw new RangeError(
            `${label} must be an integer between ${MIN_IDENTITY_PII_BACKFILL_BATCH_SIZE} and ${MAX_IDENTITY_PII_BACKFILL_BATCH_SIZE}, received ${String(batchSize)}.`,
        );
    }

    return batchSize;
}

function resolveIdentityPiiOption(option: IdentityPiiOption): ResolvedIdentityPiiConfig
{
    if (isDirectIdentityPiiPort(option))
    {
        return Object.freeze({
            port: option,
            strictTokenOnly: false,
            autoBackfillOnBoot: true,
            backfillBatchSize: DEFAULT_IDENTITY_PII_BACKFILL_BATCH_SIZE,
        });
    }

    const read = readOptions<IdentityPiiConfig>('identityPii', option as IdentityPiiConfig, IDENTITY_PII_CONFIG_OPTIONS);

    if (!hasAllPortMethods(read.port))
    {
        throw new TypeError(
            'identityPii.port must implement all 6 IdentityPiiPort methods (formatUserActorId, parseUserActorId, '
            + 'lookupDigestForAuthEmail, protectAccountEmail, openAccountEmailForSend, destroyAccountSubject).',
        );
    }

    if (read.strictTokenOnly !== undefined && typeof read.strictTokenOnly !== 'boolean')
    {
        throw new TypeError(`identityPii.strictTokenOnly must be a boolean, received ${typeof read.strictTokenOnly}.`);
    }

    if (read.autoBackfillOnBoot !== undefined && typeof read.autoBackfillOnBoot !== 'boolean')
    {
        throw new TypeError(`identityPii.autoBackfillOnBoot must be a boolean, received ${typeof read.autoBackfillOnBoot}.`);
    }

    const backfillBatchSize = read.backfillBatchSize === undefined
        ? DEFAULT_IDENTITY_PII_BACKFILL_BATCH_SIZE
        : assertValidBackfillBatchSize(read.backfillBatchSize);

    return Object.freeze({
        port: read.port,
        strictTokenOnly: read.strictTokenOnly ?? false,
        autoBackfillOnBoot: read.autoBackfillOnBoot ?? true,
        backfillBatchSize,
    });
}

/**
 * Configure `@spfn/auth`'s zero-dependency `IdentityPiiPort` integration.
 *
 * Validates `backfillBatchSize` (`1..1000`) eagerly and throws `RangeError`
 * immediately when out of bounds. Omitting `option` (`undefined`) leaves any
 * previously configured port intact.
 */
export function configureIdentityPii(option?: IdentityPiiOption): void
{
    if (option === undefined)
    {
        return;
    }

    activeConfig = resolveIdentityPiiOption(option);
}

/**
 * Read the resolved `IdentityPiiConfig`, or `null` when unconfigured.
 */
export function getIdentityPiiConfig(): ResolvedIdentityPiiConfig | null
{
    return activeConfig;
}

/**
 * Reset `IdentityPiiConfig` to unconfigured (`null`). Intended for tests.
 */
export function resetIdentityPiiConfig(): void
{
    activeConfig = null;
}

/**
 * Whether `value` is an opaque email personal-data token (`val_e_<26 Crockford base32 chars>`).
 */
export function isEmailPiiToken(value: string | null | undefined): value is string
{
    return typeof value === 'string' && EMAIL_PII_TOKEN_RE.test(value);
}

/**
 * Whether `value` is an `ed1:<64 hex chars>` email lookup digest target.
 */
export function isDigestTarget(value: string | null | undefined): value is string
{
    return typeof value === 'string' && EMAIL_DIGEST_TARGET_RE.test(value);
}

/**
 * Encode a lookup digest `Buffer` as an `ed1:<hex>` target string.
 */
export function formatDigestTarget(digest: Buffer): string
{
    return `${EMAIL_DIGEST_TARGET_PREFIX}${digest.toString('hex')}`;
}

/**
 * Normalize an email string for custody digest / lookup (`NFC` + `trim` + `toLowerCase`).
 */
export function normalizeIdentityEmail(email: string): string
{
    return email.normalize('NFC').trim().toLowerCase();
}

function isValidationFailure(error: unknown): boolean
{
    if (error instanceof ValidationError)
    {
        return true;
    }

    if (typeof error === 'object' && error !== null)
    {
        const record = error as { statusCode?: unknown; status?: unknown; name?: unknown };

        return record.statusCode === 400 || record.status === 400 || record.name === 'ValidationError';
    }

    return false;
}

/**
 * Compute the keyed lookup digest for an input email on read/lock paths.
 *
 * Returns `null` without calling `port.lookupDigestForAuthEmail` when:
 * - `identityPii` is unconfigured,
 * - `email` is already a `val_e_*` token, or
 * - `email` (after NFC + trim + lowercase) does not match basic `local@domain.tld` syntax
 *   (so malformed login/lookup inputs answer 401/not-found rather than throwing 400 `ValidationError`).
 *
 * Also catches any 400 / `ValidationError` thrown by `port.lookupDigestForAuthEmail`
 * and returns `null`.
 */
export async function safeLookupDigestForAuthEmail(email: string): Promise<Buffer | null>
{
    const config = activeConfig;
    if (!config)
    {
        return null;
    }

    if (typeof email !== 'string' || isEmailPiiToken(email))
    {
        return null;
    }

    const normalized = normalizeIdentityEmail(email);
    if (isEmailPiiToken(normalized) || !SAFE_LOOKUP_EMAIL_RE.test(normalized))
    {
        return null;
    }

    try
    {
        return await config.port.lookupDigestForAuthEmail(normalized);
    }
    catch (error)
    {
        if (isValidationFailure(error))
        {
            return null;
        }

        throw error;
    }
}

/**
 * Resolve a stored email column (`val_e_*` token or Stage 1–2 legacy plaintext)
 * to its normalized plaintext email for outbound delivery, password-rule checks,
 * domain policy checks, or authenticator display.
 *
 * - `!stored` -> `null`
 * - `identityPii` unconfigured -> `stored`
 * - `isEmailPiiToken(stored)` -> `await port.openAccountEmailForSend(stored, options)`
 * - Non-token while `strictTokenOnly` is `true` -> throws `PlaintextEmailDisallowedError`
 *   (never quoting `stored`)
 * - Non-token during Stage 1–2 (`!strictTokenOnly`) -> `normalizeEmail(stored)`
 */
export async function resolveStoredEmailPlaintext(
    stored: string | null | undefined,
    options?: {
        recordSend?: boolean;
        accessor?: IdentityPiiAccessor;
        reason?: string;
    },
): Promise<string | null>
{
    if (!stored)
    {
        return null;
    }

    const config = activeConfig;
    if (!config)
    {
        return stored;
    }

    if (isEmailPiiToken(stored))
    {
        return await config.port.openAccountEmailForSend(stored, options);
    }

    if (config.strictTokenOnly)
    {
        throw new PlaintextEmailDisallowedError();
    }

    return normalizeEmail(stored);
}

/**
 * Derive two deterministic signed 32-bit advisory-lock keys from the first 8 bytes
 * of an email lookup digest (`pg_advisory_xact_lock(int4, int4)`), used during
 * Stage 1–2 writes to serialize concurrent legacy-vs-token uniqueness checks.
 */
export function advisoryLockKeysFromDigest(digest: Buffer): readonly [number, number]
{
    const source = digest.length >= 8 ? digest : createHash('sha256').update(digest).digest();

    return [source.readInt32BE(0), source.readInt32BE(4)];
}

/**
 * Verify whether a verification token's `target` claim matches an email address:
 * - Rejects empty strings, `val_e_*` tokens, and `ed1:<hex>` strings supplied as `normalizedEmail`
 *   in every mode so raw tokens or digest targets can never spoof an email match.
 * - Unconfigured: exact match on `normalizedEmail` (never `ed1:<hex>`).
 * - `identityPii` configured: matches `'ed1:' + lookupDigest.toString('hex')`
 *   (plus non-digest, non-token `normalizedEmail` when `!strictTokenOnly` for rolling-upgrade in-flight tokens).
 */
export function matchesVerificationTokenEmailTarget(
    tokenTarget: string,
    normalizedEmail: string,
    lookupDigest: Buffer | null,
): boolean
{
    if (
        typeof tokenTarget !== 'string'
        || typeof normalizedEmail !== 'string'
        || tokenTarget.length === 0
        || normalizedEmail.length === 0
        || isEmailPiiToken(tokenTarget)
        || isEmailPiiToken(normalizedEmail)
        || isDigestTarget(normalizedEmail)
    )
    {
        return false;
    }

    const piiConfig = activeConfig;
    if (!piiConfig)
    {
        return !isDigestTarget(tokenTarget) && tokenTarget === normalizedEmail;
    }

    if (lookupDigest && tokenTarget === formatDigestTarget(lookupDigest))
    {
        return true;
    }

    return !piiConfig.strictTokenOnly && !isDigestTarget(tokenTarget) && tokenTarget === normalizedEmail;
}

/**
 * Destroy an identity PII custody subject, ignoring 404 / `NotFoundError` when
 * the subject was already destroyed (e.g. by a retention sweep or retry) while
 * rethrowing any 5xx / KMS / transaction fault so callers roll back atomically.
 */
export async function destroyIdentityPiiSubjectBestEffort(
    port: IdentityPiiPort,
    subjectId: string | null | undefined,
    reason: string,
): Promise<void>
{
    if (!subjectId)
    {
        return;
    }

    try
    {
        await port.destroyAccountSubject(subjectId, undefined, { reason });
    }
    catch (error)
    {
        if (
            error instanceof NotFoundError
            || (typeof error === 'object' && error !== null && (
                (error as { statusCode?: unknown }).statusCode === 404
                || (error as { status?: unknown }).status === 404
            ))
        )
        {
            return;
        }

        throw error;
    }
}
