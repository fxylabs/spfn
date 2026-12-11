/**
 * Users Repository
 *
 * 사용자 데이터 관리를 위한 Repository
 * BaseRepository를 상속받아 자동 트랜잭션 컨텍스트 지원 및 Read/Write 분리
 */

import { eq, and, or, inArray, isNull, notExists, sql, type EmptyRelations, type SQL } from 'drizzle-orm';
import { alias, type AnyPgColumn } from 'drizzle-orm/pg-core';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { runInTransaction, type RepositoryDatabase } from '@spfn/core/db';
import { EntityNotFoundError, NotFoundError } from '@spfn/core/errors';

import { rolePermissions, roles, NewUser, users, permissions, userPermissions, type User } from '../entities';
import { userPublicKeys, type UserPublicKey } from '../entities/user-public-keys';
import { oauth2Grants, type OAuth2Grant } from '../entities/oauth2-grants';
import { normalizeEmail, normalizeOptionalEmail } from '../helpers/email';
import { AccountBusyError } from '@spfn/auth/errors';
import {
    advisoryLockKeysFromDigest,
    getIdentityPiiConfig,
    isDigestTarget,
    isEmailPiiToken,
    PlaintextEmailDisallowedError,
    safeLookupDigestForAuthEmail,
} from '../lib/identity-pii';
import { isLockTimeout } from '../lib/lock-timeout';
import type { AdmittedPasswordHash } from '../lib/password-rule';
import { lockingRoot, recordAccountLock, type AccountLockMethod } from './account-lock';
import { AccountStateRepository, type AccountWrites } from './account-state.repository';

/**
 * How long a request waits for an account's lock before it answers
 * `AccountBusyError`. Every holder writes a handful of rows and runs no network
 * call and no password hash under it, so a wait this long means something is
 * wrong with the holder, not that the queue is long.
 */
export const ACCOUNT_LOCK_TIMEOUT_MS = 5_000;

/**
 * Rows one statement of the boot email backfill folds (`normalizeEmailsExcept`):
 * the most account rows a `lockAccount` can find held by it at once.
 */
export const EMAIL_NORMALIZATION_BATCH = 500;

/** Either handle a repository method reads through: `this.db` or `this.readDb`. */
type Database = RepositoryDatabase<PostgresJsDatabase<EmptyRelations>>;

/**
 * What `updateById` may change: every column but `status` and `deletion`.
 *
 * An account's status is written by `setAccountStatus` alone, and its deletion
 * by `setAccountDeletion`, because a value that forbids access has to end the
 * account's sessions in the same transaction — a column write here would
 * change it and clear nothing.
 */
export type UserUpdate = Omit<Partial<NewUser>, 'status' | 'deletion' | 'passwordHash'> & PasswordHashWrite;

/**
 * What `create` writes: a new row, whose password hash — like every one this
 * repository writes — is an `AdmittedPasswordHash`.
 */
export type NewUserRow = Omit<NewUser, 'passwordHash'> & PasswordHashWrite;

/**
 * A password hash is written only as an `AdmittedPasswordHash`, which the
 * app's `password.validate` has been asked about (`services/password-rule`);
 * null erases it. A hash from `hashPassword` alone does not type-check here.
 */
interface PasswordHashWrite
{
    passwordHash?: AdmittedPasswordHash | null;
}

/**
 * A role as a user-with-role read loads it. `isActive` travels with it because
 * a deactivated role confers nothing (`resolveRoleInForce`), and the read that
 * already runs is where that is learned.
 */
export interface StoredRole
{
    id: number;
    name: string;
    displayName: string;
    priority: number;
    isActive: boolean;
}

/** A user row with the role that row stores, as the admission reads load it. */
export interface UserWithStoredRole
{
    user: User;
    role: StoredRole | null;
}

/** A permission as the authority read answers it — the shape `/_auth/session` lists. */
export interface PermissionSummary
{
    id: number;
    name: string;
    displayName: string;
    category: string | undefined;
}

/**
 * One account's authority inputs, from one statement on the primary: the
 * account and its stored role, the active permissions of that role, and the
 * account's own overrides in force — grants of active permissions that have
 * not expired, and revocations that have not expired.
 */
export interface AuthorityRead extends UserWithStoredRole
{
    rolePermissions: PermissionSummary[];
    grants: PermissionSummary[];
    /** When each of `grants` that expires does, by permission id. */
    grantExpiries: GrantExpiry[];
    revokes: string[];
}

/** A grant in force that expires, and when. */
export interface GrantExpiry
{
    permissionId: number;
    expiresAt: Date;
}

/** The role columns every user-with-role read selects beside the user row. */
const ROLE_COLUMNS = {
    roleId: roles.id,
    roleName: roles.name,
    roleDisplayName: roles.displayName,
    rolePriority: roles.priority,
    roleIsActive: roles.isActive,
};

interface RoleColumns
{
    roleId: number | null;
    roleName: string | null;
    roleDisplayName: string | null;
    rolePriority: number | null;
    roleIsActive: boolean | null;
}

/** The stored role of a user-with-role row, or null for an account that holds none. */
function storedRole(row: RoleColumns): StoredRole | null
{
    return row.roleName
        ? { id: row.roleId!, name: row.roleName, displayName: row.roleDisplayName!, priority: row.rolePriority!, isActive: row.roleIsActive! }
        : null;
}

type PermissionJson = Omit<PermissionSummary, 'category'> & { category: string | null };

const PERMISSION_JSON = sql`json_build_object('id', ${permissions.id}, 'name', ${permissions.name}, 'displayName', ${permissions.displayName}, 'category', ${permissions.category})`;

/** An override that has not expired. */
const OVERRIDE_IN_FORCE = sql`(${userPermissions.expiresAt} is null or ${userPermissions.expiresAt} > now())`;

/** The active permissions mapped to the account's stored role, as a JSON array. */
const ROLE_PERMISSIONS_JSON = sql<PermissionJson[]>`coalesce((
    select json_agg(${PERMISSION_JSON}) from ${rolePermissions}
    inner join ${permissions} on ${permissions.id} = ${rolePermissions.permissionId}
    where ${rolePermissions.roleId} = ${users.roleId} and ${permissions.isActive}
), '[]'::json)`;

/** The account's grants in force of active permissions, as a JSON array. */
const GRANTS_JSON = sql<PermissionJson[]>`coalesce((
    select json_agg(${PERMISSION_JSON}) from ${userPermissions}
    inner join ${permissions} on ${permissions.id} = ${userPermissions.permissionId}
    where ${userPermissions.userId} = ${users.id} and ${userPermissions.granted} and ${permissions.isActive} and ${OVERRIDE_IN_FORCE}
), '[]'::json)`;

/** When each of the account's grants in force that expires does, as a JSON array. */
const GRANT_EXPIRIES_JSON = sql<Array<{ permissionId: number; expiresAt: string }>>`coalesce((
    select json_agg(json_build_object('permissionId', ${permissions.id}, 'expiresAt', ${userPermissions.expiresAt})) from ${userPermissions}
    inner join ${permissions} on ${permissions.id} = ${userPermissions.permissionId}
    where ${userPermissions.userId} = ${users.id} and ${userPermissions.granted} and ${permissions.isActive} and ${userPermissions.expiresAt} > now()
), '[]'::json)`;

/** The names of the account's revocations in force, as a JSON array. */
const REVOKES_JSON = sql<string[]>`coalesce((
    select json_agg(${permissions.name}) from ${userPermissions}
    inner join ${permissions} on ${permissions.id} = ${userPermissions.permissionId}
    where ${userPermissions.userId} = ${users.id} and not ${userPermissions.granted} and ${OVERRIDE_IN_FORCE}
), '[]'::json)`;

function toPermissionSummary(permission: PermissionJson): PermissionSummary
{
    return { ...permission, category: permission.category ?? undefined };
}

/**
 * What a case-insensitive email lookup found.
 *
 * - `none`: no row holds the address in any case
 * - `account`: one account is the address — the row stored in canonical form
 *   when there is one, else the only row that folds onto it
 * - `ambiguous`: two or more rows fold onto the address and none is stored in
 *   canonical form, so no one of them can be chosen as its owner
 */
export type FoldedEmailMatch =
    | { kind: 'none' }
    | { kind: 'account'; user: User }
    | { kind: 'ambiguous' };

/**
 * `users.email` folded, compared with an address already normalised.
 *
 * Written exactly as the expression `users_email_folded_idx` is built on, so
 * the planner can use that index; `lower(email)` alone would not match it.
 * `lower(btrim(...))` is the SQL spelling of `normalizeEmail`.
 */
function foldedEmailEquals(normalizedEmail: string, email: AnyPgColumn = users.email)
{
    return sql`lower(btrim(${email})) = ${normalizedEmail}`;
}

/** The row an email, or else a phone, names: the address as stored once normalised, the phone as given. */
function emailOrPhoneEquals(email?: string, phone?: string): SQL
{
    return email ? eq(users.email, normalizeEmail(email)) : eq(users.phone, phone!);
}

/**
 * Raise a synthetic Postgres unique-violation (`SQLSTATE 23505`) when a Stage 1–2
 * token write collides with an unbackfilled legacy row (`email_lookup_digest IS NULL`),
 * without quoting any email address in the error text.
 */
function createLegacyEmailUniqueViolation(constraint: string): Error
{
    const driverError = Object.assign(
        new Error(`duplicate key value violates unique constraint "${constraint}"`),
        {
            code: '23505',
            constraint_name: constraint,
            constraint,
        },
    );

    return new Error(`Failed query: unique constraint "${constraint}" violated`, { cause: driverError });
}

/**
 * Dual-read / strict-token predicate for matching `users` by email when `identityPii` is active.
 */
function identityPiiEmailWhere(
    email: string,
    lookupDigest: Buffer | null,
    strictTokenOnly: boolean,
    columns: { email: AnyPgColumn; emailLookupDigest: AnyPgColumn } = {
        email: users.email,
        emailLookupDigest: users.emailLookupDigest,
    },
): SQL
{
    const normalizedEmail = normalizeEmail(email);
    if (isEmailPiiToken(email) || isEmailPiiToken(normalizedEmail) || isDigestTarget(normalizedEmail))
    {
        return sql`false`;
    }

    if (strictTokenOnly)
    {
        return lookupDigest ? eq(columns.emailLookupDigest, lookupDigest) : sql`false`;
    }

    const legacyMatch = and(isNull(columns.emailLookupDigest), foldedEmailEquals(normalizedEmail, columns.email))!;

    return lookupDigest
        ? or(eq(columns.emailLookupDigest, lookupDigest), legacyMatch)!
        : legacyMatch;
}

/**
 * Constant-parameter lock predicate for `lockAccountByEmailOrPhone` when `identityPii` is active (#486).
 */
function identityPiiLockEmailWhere(email: string, lookupDigest: Buffer | null, strictTokenOnly: boolean): SQL
{
    const normalizedEmail = normalizeEmail(email);
    if (isEmailPiiToken(email) || isEmailPiiToken(normalizedEmail) || isDigestTarget(normalizedEmail))
    {
        return sql`(${users.emailLookupDigest} = ${Buffer.alloc(32)} AND false)`;
    }

    const digestCondition = lookupDigest
        ? eq(users.emailLookupDigest, lookupDigest)
        : sql`(${users.emailLookupDigest} = ${Buffer.alloc(32)} AND false)`;

    if (strictTokenOnly)
    {
        return digestCondition;
    }

    return or(digestCondition, and(isNull(users.emailLookupDigest), foldedEmailEquals(normalizedEmail)))!;
}

/**
 * Users Repository 클래스
 *
 * BaseRepository를 상속받아 다음 기능을 제공:
 * - 자동 트랜잭션 컨텍스트 감지 및 사용
 * - Read/Write 연결 분리 (replica 활용)
 * - 타입 안전성
 */
export class UsersRepository extends AccountStateRepository
{
    static override readonly accountWrites: AccountWrites<UsersRepository> = {
        lockAccountWhere: { exempt: 'the lock statement itself (lockAccount, lockAccountByEmailOrPhone), and the transaction-local lock_timeout set around it' },
        create: { exempt: 'a new account: no other transaction can name its row before this one commits' },
        normalizeEmailsExcept: { exempt: 'the boot backfill of email casing (normalizeStoredEmails), which under a rolling deploy runs while other instances serve: it writes no status, key generation or password, and folds in batches of EMAIL_NORMALIZATION_BATCH rows, one short statement each, so a lockAccount waits behind one batch at most rather than a table-wide rewrite' },
        scrubDeletedSyntheticEmails: { exempt: 'the identity PII email backfill scrubbing synthetic deleted-*@deleted.invalid placeholders on already-deleted rows: writes no status, key generation or password' },
        acquireEmailDigestAdvisoryLock: { exempt: 'transaction-scoped PostgreSQL advisory lock on email lookup digest keys: writes no table row' },
        backfillProtectedEmailRow: { account: id => id },
        fillEmailIfUnheld: { account: id => id },
        setEmailSubjectIdIfNull: { account: id => id },
        updateById: { account: id => id },
        updatePassword: { account: id => id },
        replaceVerifiedPasswordHash: { account: id => id },
        updateLastLogin: { account: id => id },
        deleteById: { account: id => id },
    };

    /**
     * Lock the account: the mutex for its credential state. Write primary.
     *
     * **The invariant.** A transaction that writes any of an account's
     * credential state — a key row (insert, activate, revoke, re-authenticate,
     * rotate, bind), a challenge that activates a key, the status, the key
     * generation, the password with the revocation it brings — calls this as
     * its first statement touching that account: before any read it will act
     * on and before any child row. Every such writer then queues on this one
     * row, so the order in which each touches the child rows afterwards cannot
     * deadlock against another. Gating state (status, generation, an existing
     * link) is read after the lock — this read, or another on the primary —
     * never before it. No network call and no password hash runs while it is
     * held. `authenticate` takes no lock.
     *
     * `FOR NO KEY UPDATE`: two lockers of one account serialise, and a child
     * row's foreign key (`FOR KEY SHARE`) is not blocked. A `FOR SHARE` would
     * deadlock two sign-ins of one account, each later updating the row it
     * shares (`lastLoginAt`).
     *
     * **The wait is bounded.** The lock statement runs under a transaction-local
     * `lock_timeout` of `ACCOUNT_LOCK_TIMEOUT_MS`, restored to what it was once
     * the lock is held; a wait that runs out answers `AccountBusyError` — a
     * typed, retryable refusal — rather than meeting `statement_timeout` as a
     * connection error.
     *
     * **Only inside a transaction.** Called with none open it throws
     * `AccountLockOutsideTransactionError` before any statement, in every run:
     * outside a transaction the lock would end with its own statement and its
     * bounded wait would not apply. Wrap the call and the writes it protects in
     * `runInTransaction` (`@spfn/core/db`).
     *
     * **One account per transaction.** The lock is recorded on the transaction,
     * and a second account's lock in it throws `SecondAccountLockError` before
     * its statement runs — in every run, not only under test. Under test every
     * write of an `AccountStateRepository` also refuses to run without the
     * lock (`assertAccountLocked`).
     *
     * @returns the account as of the lock, or null when no such account exists
     */
    async lockAccount(id: number): Promise<User | null>
    {
        return await this.lockAccountWhere('lockAccount', eq(users.id, id), id);
    }

    /**
     * Lock the account an email or a phone names — the row
     * `findByEmailOrPhoneOnPrimary` reads — as `lockAccount` locks it by id:
     * the same row, the same bounded wait, the same three statements. An
     * identifier that names no account sends them too, locks nothing and
     * answers null, so a sign-in attempt sends the same statements whether
     * or not its identifier is an account's — and, with no transaction open,
     * is refused as a known one is, before any statement. It does not do the
     * same work: a row locked assigns the transaction an id, whose commit
     * writes and flushes a WAL record, and no row assigns none — about
     * 0.85 ms per wrong password, accepted for now (#486).
     *
     * The lock is recorded once the row is known: call it as the transaction's
     * first account lock, as a sign-in attempt's own transaction does.
     *
     * @returns the account as of the lock, or null when the identifier names none
     */
    async lockAccountByEmailOrPhone(email?: string, phone?: string): Promise<User | null>
    {
        // Check transaction context synchronously before any async digest computation
        // so calling outside a transaction fails immediately with 0 side effects (#494).
        lockingRoot('lockAccountByEmailOrPhone');

        const piiConfig = getIdentityPiiConfig();
        if (!email || !piiConfig)
        {
            return await this.lockAccountWhere('lockAccountByEmailOrPhone', emailOrPhoneEquals(email, phone));
        }

        const lookupDigest = isEmailPiiToken(email) ? null : await safeLookupDigestForAuthEmail(email);
        const where = identityPiiLockEmailWhere(email, lookupDigest, piiConfig.strictTokenOnly);

        return await this.lockAccountWhere('lockAccountByEmailOrPhone', where, undefined, true);
    }

    /**
     * `lockAccount`'s statements: the row `where` names, locked under the
     * bounded `lock_timeout`. Refused before the first of them when no
     * transaction is open. The lock is recorded before them when the caller
     * names the account (`id`), so a second account is refused before its
     * statement; otherwise once the row is known.
     */
    private async lockAccountWhere(
        method: AccountLockMethod,
        where: SQL,
        id?: number,
        limitOne: boolean = false,
    ): Promise<User | null>
    {
        const root = lockingRoot(method, id);

        if (id !== undefined)
        {
            recordAccountLock(root, id);
        }

        const [setting] = await this.db.execute<{ previous: string }>(
            sql`select current_setting('lock_timeout') as previous, set_config('lock_timeout', ${String(ACCOUNT_LOCK_TIMEOUT_MS)}, true)`,
        );
        const baseQuery = this.db
            .select()
            .from(users)
            .where(where);
        const query = limitOne
            ? baseQuery.orderBy(users.id).limit(1).for('no key update')
            : baseQuery.for('no key update');
        const result = await query
            .catch((error: unknown) => Promise.reject(isLockTimeout(error) ? new AccountBusyError() : error));

        await this.db.execute(sql`select set_config('lock_timeout', ${setting!.previous}, true)`);

        const user = result[0] ?? null;

        if (user && id === undefined)
        {
            recordAccountLock(root, user.id);
        }

        return user;
    }

    /**
     * ID로 사용자 조회
     * Read replica 사용
     */
    async findById(id: number)
    {
        const result = await this.readDb
            .select()
            .from(users)
            .where(eq(users.id, id))
            .limit(1);

        return result[0] ?? null;
    }

    /**
     * ID로 사용자 조회 — Write primary에서 직접 읽는다.
     *
     * 복제 지연 창에서 status/deletion 전이(예: 삭제 요청으로 deletion='pending' 전환)를 놓치면
     * 안 되는 게이트(OAuth 세션 발급 등)가 사용한다. 일반 조회는 `findById`(replica)를
     * 계속 사용할 것.
     */
    async findByIdOnPrimary(id: number)
    {
        const result = await this.db
            .select()
            .from(users)
            .where(eq(users.id, id))
            .limit(1);

        return result[0] ?? null;
    }

    /**
     * 이메일로 사용자 조회
     * Read replica 사용
     */
    async findByEmail(email: string)
    {
        const piiConfig = getIdentityPiiConfig();
        if (!piiConfig)
        {
            const result = await this.readDb
                .select()
                .from(users)
                .where(eq(users.email, normalizeEmail(email)))
                .limit(1);

            return result[0] ?? null;
        }

        const lookupDigest = isEmailPiiToken(email) ? null : await safeLookupDigestForAuthEmail(email);
        const normalizedEmail = normalizeEmail(email);
        const result = await this.readDb
            .select()
            .from(users)
            .where(identityPiiEmailWhere(email, lookupDigest, piiConfig.strictTokenOnly))
            .orderBy(
                piiConfig.strictTokenOnly || isEmailPiiToken(email)
                    ? users.id
                    : sql`(${lookupDigest ? sql`${users.emailLookupDigest} = ${lookupDigest}` : sql`false`} OR ${users.email} = ${normalizedEmail}) DESC`,
                users.id,
            )
            .limit(1);

        return result[0] ?? null;
    }

    /**
     * 이메일로 사용자 조회 — 저장된 형태와 무관하게 찾는다.
     *
     * `findByEmail` asks whether a row holds this exact address; this asks
     * whether any row *is* this address, whatever form it was written in. The
     * difference matters to a caller that answers "no" by creating an account:
     * a lookup that misses a row stored in another form would make a second
     * account for a person who already has one, and the unique constraint
     * cannot object because the two stored strings differ.
     *
     * The predicate is served by `users_email_folded_idx`. Admin seeding keeps
     * this method rather than `findByFoldedEmail` because it reads the write
     * primary — the answer decides whether to insert — and takes any one row:
     * a seeded admin whose address is held by several case variants is skipped
     * either way.
     */
    async findByEmailInAnyStoredForm(email: string)
    {
        const piiConfig = getIdentityPiiConfig();
        if (!piiConfig)
        {
            const result = await this.db
                .select()
                .from(users)
                .where(foldedEmailEquals(normalizeEmail(email)))
                .limit(1);

            return result[0] ?? null;
        }

        const lookupDigest = isEmailPiiToken(email) ? null : await safeLookupDigestForAuthEmail(email);
        const result = await this.db
            .select()
            .from(users)
            .where(identityPiiEmailWhere(email, lookupDigest, piiConfig.strictTokenOnly))
            .limit(1);

        return result[0] ?? null;
    }

    /**
     * Which account an address belongs to, whatever case it is stored in.
     *
     * For the checks that answer "no account" by creating one or letting a
     * signup proceed: `findByEmail` misses a row the boot backfill left in
     * another case, and the caller would make a second account for a person
     * who already has one. Callers that act *as* an account (login, password
     * reset) keep the exact lookup.
     *
     * A row stored in canonical form wins over its case variants, as the exact
     * lookup always chose it; without one, a single variant is the account and
     * two or more are `ambiguous`. One query: canonical row first, then by id,
     * and two rows are enough to tell the cases apart.
     *
     * Read replica, like `findByEmail` — inside a transaction, the transaction.
     */
    async findByFoldedEmail(email: string): Promise<FoldedEmailMatch>
    {
        const piiConfig = getIdentityPiiConfig();
        if (!piiConfig)
        {
            const normalizedEmail = normalizeEmail(email);
            const [first, second] = await this.readDb
                .select()
                .from(users)
                .where(foldedEmailEquals(normalizedEmail))
                .orderBy(sql`(${users.email} = ${normalizedEmail}) DESC`, users.id)
                .limit(2);

            if (!first)
            {
                return { kind: 'none' };
            }

            return !second || first.email === normalizedEmail
                ? { kind: 'account', user: first }
                : { kind: 'ambiguous' };
        }

        if (isEmailPiiToken(email) || isEmailPiiToken(normalizeEmail(email)))
        {
            return { kind: 'none' };
        }

        const lookupDigest = await safeLookupDigestForAuthEmail(email);
        if (piiConfig.strictTokenOnly)
        {
            if (!lookupDigest)
            {
                return { kind: 'none' };
            }

            const [user] = await this.readDb
                .select()
                .from(users)
                .where(eq(users.emailLookupDigest, lookupDigest))
                .limit(1);

            return user ? { kind: 'account', user } : { kind: 'none' };
        }

        const normalizedEmail = normalizeEmail(email);
        const [first, second] = await this.readDb
            .select()
            .from(users)
            .where(identityPiiEmailWhere(email, lookupDigest, false))
            .orderBy(
                sql`(${lookupDigest ? sql`${users.emailLookupDigest} = ${lookupDigest}` : sql`false`} OR ${users.email} = ${normalizedEmail}) DESC`,
                users.id,
            )
            .limit(2);

        if (!first)
        {
            return { kind: 'none' };
        }

        const firstIsCanonical = (
            lookupDigest !== null
            && first.emailLookupDigest !== null
            && Buffer.compare(first.emailLookupDigest, lookupDigest) === 0
        ) || first.email === normalizedEmail;

        return !second || firstIsCanonical
            ? { kind: 'account', user: first }
            : { kind: 'ambiguous' };
    }

    /**
     * 전화번호로 사용자 조회
     * Read replica 사용
     */
    async findByPhone(phone: string)
    {
        const result = await this.readDb
            .select()
            .from(users)
            .where(eq(users.phone, phone))
            .limit(1);

        return result[0] ?? null;
    }

    /**
     * 사용자명으로 사용자 조회
     * Read replica 사용
     */
    async findByUsername(username: string)
    {
        const result = await this.readDb
            .select()
            .from(users)
            .where(eq(users.username, username))
            .limit(1);

        return result[0] ?? null;
    }

    /**
     * Public ID(UUID)로 사용자 조회
     * Read replica 사용
     */
    async findByPublicId(publicId: string)
    {
        const result = await this.readDb
            .select()
            .from(users)
            .where(eq(users.publicId, publicId))
            .limit(1);

        return result[0] ?? null;
    }

    /**
     * 이메일 또는 전화번호로 사용자 조회
     * Read replica 사용
     */
    async findByEmailOrPhone(email?: string, phone?: string)
    {
        return this.selectByEmailOrPhone(this.readDb, email, phone);
    }

    /**
     * 이메일 또는 전화번호로 사용자 조회 — Write primary에서 직접 읽는다.
     *
     * For the callers that compare a password against what this returns outside
     * any transaction — sign-in and deletion cancel, which own their
     * transactions so a recorded failure survives the refusal. A replica a
     * moment behind a password change would still accept the old password.
     */
    async findByEmailOrPhoneOnPrimary(email?: string, phone?: string)
    {
        return this.selectByEmailOrPhone(this.db, email, phone);
    }

    private async selectByEmailOrPhone(db: Database, email?: string, phone?: string)
    {
        if (!email && !phone)
        {
            return null;
        }

        const piiConfig = getIdentityPiiConfig();
        if (!email || !piiConfig)
        {
            const result = await db
                .select()
                .from(users)
                .where(emailOrPhoneEquals(email, phone))
                .limit(1);

            return result[0] ?? null;
        }

        const lookupDigest = isEmailPiiToken(email) ? null : await safeLookupDigestForAuthEmail(email);
        const result = await db
            .select()
            .from(users)
            .where(identityPiiEmailWhere(email, lookupDigest, piiConfig.strictTokenOnly))
            .orderBy(users.id)
            .limit(1);

        return result[0] ?? null;
    }

    /**
     * ID로 사용자 + Role 조회 (leftJoin)
     * Read replica 사용
     *
     * roleId가 null인 유저는 role: null 반환.
     * 요청의 admission을 판정하는 호출자는 `findByIdWithRoleOnPrimary`를 쓸 것.
     */
    async findByIdWithRole(id: number)
    {
        return this.selectByIdWithRole(this.readDb, id);
    }

    /**
     * ID로 사용자 + Role 조회 (leftJoin) — Write primary에서 직접 읽는다.
     *
     * 복제 지연 창에서 status 전이(예: 정지)를 놓치면 안 되는 admission 게이트
     * (clientProofV1, authenticate, optionalAuth)가 사용한다. 일반 조회는
     * `findByIdWithRole`(replica)를 계속 사용할 것.
     */
    async findByIdWithRoleOnPrimary(id: number)
    {
        return this.selectByIdWithRole(this.db, id);
    }

    private async selectByIdWithRole(db: Database, id: number): Promise<UserWithStoredRole | null>
    {
        const result = await db
            .select({ user: users, ...ROLE_COLUMNS })
            .from(users)
            .leftJoin(roles, eq(users.roleId, roles.id))
            .where(eq(users.id, id))
            .limit(1);

        const row = result[0];

        return row ? { user: row.user, role: storedRole(row) } : null;
    }

    /**
     * Everything `resolveAuthority` decides on, in one statement on the
     * primary — where the admission reads the role too, so a demotion takes
     * effect on permission checks no later than on role checks.
     *
     * @returns null when no such user exists
     */
    async findAuthorityOnPrimary(id: number): Promise<AuthorityRead | null>
    {
        const [read] = await this.selectAuthorities(eq(users.id, id));

        return read ?? null;
    }

    /**
     * `findAuthorityOnPrimary` for many accounts, in one statement whatever
     * their number: the ids travel as one array parameter (`= any($1)`), not
     * one parameter each as `in (...)` would, so the protocol's 65 535
     * parameters a statement do not bound the list.
     *
     * An empty list is answered without a statement.
     *
     * @returns one read per existing user, in no particular order; an id with
     *   no user has none
     */
    async findAuthoritiesOnPrimary(ids: readonly number[]): Promise<AuthorityRead[]>
    {
        if (ids.length === 0)
        {
            return [];
        }

        return this.selectAuthorities(sql`${users.id} = any(${sql.param(ids)}::bigint[])`);
    }

    private async selectAuthorities(where: SQL): Promise<AuthorityRead[]>
    {
        const rows = await this.db
            .select({
                user: users,
                ...ROLE_COLUMNS,
                rolePermissions: ROLE_PERMISSIONS_JSON,
                grants: GRANTS_JSON,
                grantExpiries: GRANT_EXPIRIES_JSON,
                revokes: REVOKES_JSON,
            })
            .from(users)
            .leftJoin(roles, eq(users.roleId, roles.id))
            .where(where);

        return rows.map(row => ({
            user: row.user,
            role: storedRole(row),
            rolePermissions: row.rolePermissions.map(toPermissionSummary),
            grants: row.grants.map(toPermissionSummary),
            grantExpiries: row.grantExpiries.map(grant => ({ permissionId: Number(grant.permissionId), expiresAt: new Date(grant.expiresAt) })),
            revokes: row.revokes,
        }));
    }

    /**
     * A user, the role it stores, and one of its device keys — on the primary,
     * in one statement.
     *
     * The admission read for a key credential: the account's status, its role
     * and the key's liveness are decided on one snapshot, and `authenticate`
     * pays for the key no query beyond the user read it always made. The key
     * is joined by owner as well as id, so a key of another account reads as
     * absent. `key` is null when the account holds no such key.
     */
    async findByIdWithRoleAndKeyOnPrimary(id: number, keyId: string): Promise<(UserWithStoredRole & { key: UserPublicKey | null }) | null>
    {
        const result = await this.db
            .select({ user: users, ...ROLE_COLUMNS, key: userPublicKeys })
            .from(users)
            .leftJoin(roles, eq(users.roleId, roles.id))
            .leftJoin(userPublicKeys, and(eq(userPublicKeys.userId, users.id), eq(userPublicKeys.keyId, keyId)))
            .where(eq(users.id, id))
            .limit(1);

        const row = result[0];

        return row ? { user: row.user, role: storedRole(row), key: row.key } : null;
    }

    /**
     * A user, the role it stores, and one of its OAuth 2.1 grants — on the
     * primary, in one statement. The grant is joined by owner as well as id;
     * `grant` is null when the account holds no such grant.
     */
    async findByIdWithRoleAndGrantOnPrimary(id: number, grantId: number): Promise<(UserWithStoredRole & { grant: OAuth2Grant | null }) | null>
    {
        const result = await this.db
            .select({ user: users, ...ROLE_COLUMNS, grant: oauth2Grants })
            .from(users)
            .leftJoin(roles, eq(users.roleId, roles.id))
            .leftJoin(oauth2Grants, and(eq(oauth2Grants.user, users.id), eq(oauth2Grants.id, grantId)))
            .where(eq(users.id, id))
            .limit(1);

        const row = result[0];

        return row ? { user: row.user, role: storedRole(row), grant: row.grant } : null;
    }

    /**
     * 주어진 역할을 저장한 사용자 목록 (email-domain policy 점검용)
     * Read replica 사용
     *
     * The two columns the policy reads and the stored role name — nothing else,
     * so a report built on it has no address to leak beyond the rule itself.
     *
     * @param roleNames - Stored role names to match
     * @param admissibleOnly - Only accounts that may be let in (`active`, no
     *   deletion asked for); every account when false
     */
    async findRoleHolders(roleNames: string[], admissibleOnly = false)
    {
        return this.readDb
            .select({
                id: users.id,
                email: users.email,
                emailVerifiedAt: users.emailVerifiedAt,
                roleName: roles.name,
            })
            .from(users)
            .innerJoin(roles, eq(users.roleId, roles.id))
            .where(and(
                inArray(roles.name, roleNames),
                admissibleOnly ? and(eq(users.status, 'active'), isNull(users.deletion)) : undefined,
            ));
    }

    /**
     * 사용자 생성
     * Write primary 사용
     */
    async create(data: NewUserRow)
    {
        const piiConfig = getIdentityPiiConfig();
        if (!piiConfig)
        {
            return await this._create(users, { ...data, email: normalizeOptionalEmail(data.email) });
        }

        if (!data.email)
        {
            return await this._create(users, { ...data, email: data.email ?? null });
        }

        if (isEmailPiiToken(data.email))
        {
            if (!data.emailLookupDigest)
            {
                throw new PlaintextEmailDisallowedError('Identity PII email token write requires emailLookupDigest');
            }

            return await this._create(users, {
                ...data,
                email: data.email,
                emailLookupDigest: data.emailLookupDigest,
                emailSubjectId: data.emailSubjectId ?? null,
            });
        }

        const normalizedPlaintext = normalizeEmail(data.email);
        const precomputedDigest = await piiConfig.port.lookupDigestForAuthEmail(normalizedPlaintext);

        return await runInTransaction(async () =>
        {
            if (!piiConfig.strictTokenOnly)
            {
                const [k1, k2] = advisoryLockKeysFromDigest(precomputedDigest);
                await this.db.execute(sql`SELECT pg_advisory_xact_lock(${k1}::int4, ${k2}::int4)`);

                const legacyHolder = await this.db
                    .select({ id: users.id })
                    .from(users)
                    .where(and(isNull(users.emailLookupDigest), foldedEmailEquals(normalizedPlaintext)))
                    .limit(1);

                if (legacyHolder.length > 0)
                {
                    throw createLegacyEmailUniqueViolation('users_email_lookup_digest_unique');
                }
            }

            const protectedEmail = await piiConfig.port.protectAccountEmail({
                email: normalizedPlaintext,
                subjectId: data.emailSubjectId ?? undefined,
            });
            if (!isEmailPiiToken(protectedEmail.emailToken))
            {
                throw new PlaintextEmailDisallowedError();
            }

            return await this._create(users, {
                ...data,
                email: protectedEmail.emailToken,
                emailLookupDigest: protectedEmail.lookupDigest,
                emailSubjectId: protectedEmail.subjectId,
            });
        }, { context: 'auth:users-create-pii' });
    }

    /**
     * User ids grouped by an address two or more rows share once folded.
     *
     * The whole comparison happens in the database and only the colliding groups
     * come back, so the size of the answer is the size of the problem rather
     * than the size of the table. `users.email` is unique, so a group of more
     * than one can only be rows that differ by capitalization or padding —
     * exactly the ones a rewrite cannot decide between.
     *
     * Every member id is returned, including a row already holding the
     * canonical form, because the operator has to compare the accounts against
     * each other to settle which is real.
     *
     * Write primary: the caller is about to rewrite rows and a replica could
     * still be showing the pre-fix state.
     */
    async findEmailConflictGroups(): Promise<number[][]>
    {
        const rows = await this.db
            .select({ ids: sql<number[]>`array_agg(${users.id} ORDER BY ${users.id})` })
            .from(users)
            .where(sql`${users.email} IS NOT NULL`)
            .groupBy(sql`lower(btrim(${users.email}))`)
            .having(sql`count(*) > 1`);

        return rows.map(row => row.ids.map(Number));
    }

    /**
     * Fold every stored address to canonical form, leaving the given ids alone.
     *
     * In the database rather than a row at a time through the application: the
     * rewrite is the same expression the detection uses, and no list of
     * addresses is ever carried through the application.
     *
     * In batches of `batchSize` rows, each its own statement. Under a rolling
     * deploy this runs while other instances serve, and an UPDATE holds the
     * row lock of every row it rewrites until it ends: one statement over a
     * legacy table would hold every pending account's row at once, and each
     * `lockAccount` behind it would wait out `ACCOUNT_LOCK_TIMEOUT_MS` and
     * answer `AccountBusyError`. A batch is short, so a lock waits behind one
     * batch at most.
     *
     * The excluded ids travel as a single array parameter, so the count of
     * conflicts cannot run into the protocol's limit on bind parameters.
     *
     * `users.email` is unique, so if an instance still running the old code
     * registers a canonical address in the moment between the conflict query
     * and a batch, that batch aborts and the error ends the run; the batches
     * before it stay folded. The next boot sees that pair as a conflict and
     * folds everything else, so the repair is deferred rather than lost.
     *
     * `lower(btrim(...))` is the SQL spelling of `normalizeEmail`. The two agree
     * on every address this package's validation accepts (ASCII, no interior
     * whitespace); an address outside that set — reachable only by an app
     * writing to the repository directly — may fold differently in a database
     * whose collation lower-cases non-ASCII letters.
     *
     * @param excludedIds - Rows to leave untouched, normally the conflict groups
     * @param batchSize - Rows one statement folds
     * @returns How many rows were rewritten
     */
    async normalizeEmailsExcept(excludedIds: number[], batchSize: number = EMAIL_NORMALIZATION_BATCH): Promise<number>
    {
        // `bigint[]`, matching the bigserial primary key. Cast to `int[]` this
        // fails outright once an install's id sequence passes 2^31 — which a
        // sequence reaches on rolled-back inserts too, not only on live rows.
        const keepConflicts = excludedIds.length > 0
            ? sql` AND NOT (${users.id} = ANY(string_to_array(${excludedIds.join(',')}, ',')::bigint[]))`
            : sql``;
        const pending = sql`${users.email} IS NOT NULL AND ${users.email} <> lower(btrim(${users.email}))${keepConflicts}`;
        let total = 0;

        for (;;)
        {
            const batch = this.db.select({ id: users.id }).from(users).where(pending).orderBy(users.id).limit(batchSize);
            const folded = await this.db
                .update(users)
                .set({ email: sql`lower(btrim(${users.email}))` })
                .where(inArray(users.id, batch))
                .returning({ id: users.id });

            total += folded.length;

            if (folded.length < batchSize)
            {
                return total;
            }
        }
    }

    /**
     * Give an account without an email a verified one — only if no account
     * holds that address in any stored form.
     *
     * One statement, so the rule is the statement: the row is written when the
     * account has no email and no committed row folds onto the address, and
     * otherwise nothing is. `false` means there was nothing to fill, not a
     * failure. A holder still uncommitted is invisible to the check: the UPDATE
     * waits for it and, once it commits, raises the unique violation on
     * `users_email_unique`. The sign-in that called it runs again
     * (`retryContendedSignIn`), and this statement then sees the holder and
     * fills nothing.
     * Write primary.
     */
    async fillEmailIfUnheld(id: number, email: string): Promise<boolean>
    {
        const piiConfig = getIdentityPiiConfig();
        if (!piiConfig)
        {
            const normalizedEmail = normalizeEmail(email);
            const holder = alias(users, 'holder');
            const filled = await this.db
                .update(users)
                .set({ email: normalizedEmail, emailVerifiedAt: new Date() })
                .where(and(
                    eq(users.id, id),
                    isNull(users.email),
                    notExists(this.db.select({ id: holder.id }).from(holder).where(foldedEmailEquals(normalizedEmail, holder.email))),
                ))
                .returning({ id: users.id });

            return filled.length > 0;
        }

        const [current] = await this.db
            .select({ email: users.email, emailSubjectId: users.emailSubjectId })
            .from(users)
            .where(eq(users.id, id))
            .limit(1);

        if (!current || current.email !== null)
        {
            return false;
        }

        const normalizedEmail = normalizeEmail(email);
        const lookupDigest = await safeLookupDigestForAuthEmail(normalizedEmail);
        if (!lookupDigest)
        {
            return false;
        }

        if (!piiConfig.strictTokenOnly)
        {
            const [k1, k2] = advisoryLockKeysFromDigest(lookupDigest);
            await this.db.execute(sql`SELECT pg_advisory_xact_lock(${k1}::int4, ${k2}::int4)`);
        }

        const holder = alias(users, 'holder');
        const holderPredicate = identityPiiEmailWhere(
            normalizedEmail,
            lookupDigest,
            piiConfig.strictTokenOnly,
            { email: holder.email, emailLookupDigest: holder.emailLookupDigest },
        );

        const existingHolder = await this.db
            .select({ id: holder.id })
            .from(holder)
            .where(holderPredicate)
            .limit(1);

        if (existingHolder.length > 0)
        {
            return false;
        }

        const protectedEmail = await piiConfig.port.protectAccountEmail({
            email: normalizedEmail,
            subjectId: current.emailSubjectId ?? undefined,
        });
        if (!isEmailPiiToken(protectedEmail.emailToken))
        {
            throw new PlaintextEmailDisallowedError();
        }

        const filled = await this.db
            .update(users)
            .set({
                email: protectedEmail.emailToken,
                emailLookupDigest: protectedEmail.lookupDigest,
                emailSubjectId: protectedEmail.subjectId,
                emailVerifiedAt: new Date(),
            })
            .where(and(
                eq(users.id, id),
                isNull(users.email),
                notExists(this.db.select({ id: holder.id }).from(holder).where(holderPredicate)),
            ))
            .returning({ id: users.id });

        return filled.length > 0;
    }

    /**
     * Record `emailSubjectId` onto an account locked by the caller when `users.email_subject_id` is still null
     * (e.g., an OAuth account whose `users.email` is null while `user_social_accounts.provider_email` is protected).
     */
    async setEmailSubjectIdIfNull(id: number, emailSubjectId: string): Promise<void>
    {
        await this.db
            .update(users)
            .set({ emailSubjectId })
            .where(and(eq(users.id, id), isNull(users.emailSubjectId)));
    }

    /**
     * 사용자 정보 업데이트
     * Write primary 사용
     */
    async updateById(id: number, data: UserUpdate)
    {
        // The type already leaves `status` and `deletion` out; this is for the
        // caller the type does not reach (JavaScript, a cast). Writing either here
        // would change it and clear nothing, which is the defect their writers end.
        if ((data as Partial<NewUser>).status !== undefined)
        {
            throw new Error('users.status is written by setAccountStatus, not updateById');
        }

        if ((data as Partial<NewUser>).deletion !== undefined)
        {
            throw new Error('users.deletion is written by setAccountDeletion, not updateById');
        }

        const piiConfig = getIdentityPiiConfig();
        let patch: UserUpdate;

        if (!('email' in data))
        {
            patch = data;
        }
        else if (!piiConfig)
        {
            // `'email' in data` rather than a truthiness check: setting it to null
            // (unlinking an address) is a real update and must not be dropped.
            patch = { ...data, email: normalizeOptionalEmail(data.email) };
        }
        else if (data.email === null || data.email === undefined)
        {
            patch = {
                ...data,
                email: null,
                emailLookupDigest: null,
            };
        }
        else if (isEmailPiiToken(data.email))
        {
            if (!data.emailLookupDigest)
            {
                throw new PlaintextEmailDisallowedError('Identity PII email token write requires emailLookupDigest');
            }
            patch = data;
        }
        else
        {
            const rawPlaintext = data.email;
            const normalizedPlaintext = normalizeEmail(rawPlaintext);
            const precomputedDigest = await piiConfig.port.lookupDigestForAuthEmail(normalizedPlaintext);

            return await runInTransaction(async () =>
            {
                let existingSubjectId = data.emailSubjectId;
                if (existingSubjectId === undefined)
                {
                    const [current] = await this.db
                        .select({ emailSubjectId: users.emailSubjectId })
                        .from(users)
                        .where(eq(users.id, id))
                        .limit(1);
                    if (!current)
                    {
                        return null;
                    }
                    existingSubjectId = current.emailSubjectId ?? null;
                }

                // Canonical lock order matching create / fillEmailIfUnheld:
                // users row lock (caller) -> digest advisory lock -> custody:subject:<subjectId>
                if (!piiConfig.strictTokenOnly)
                {
                    const [k1, k2] = advisoryLockKeysFromDigest(precomputedDigest);
                    await this.db.execute(sql`SELECT pg_advisory_xact_lock(${k1}::int4, ${k2}::int4)`);

                    const legacyCollision = await this.db
                        .select({ id: users.id })
                        .from(users)
                        .where(and(
                            sql`${users.id} <> ${id}`,
                            isNull(users.emailLookupDigest),
                            foldedEmailEquals(normalizedPlaintext),
                        ))
                        .limit(1);

                    if (legacyCollision.length > 0)
                    {
                        throw createLegacyEmailUniqueViolation('users_email_lookup_digest_unique');
                    }
                }

                const protectedEmail = await piiConfig.port.protectAccountEmail({
                    email: normalizedPlaintext,
                    subjectId: existingSubjectId ?? undefined,
                });
                if (!isEmailPiiToken(protectedEmail.emailToken))
                {
                    throw new PlaintextEmailDisallowedError();
                }

                const updated = await this.db
                    .update(users)
                    .set({
                        ...data,
                        email: protectedEmail.emailToken,
                        emailLookupDigest: protectedEmail.lookupDigest,
                        emailSubjectId: protectedEmail.subjectId,
                    })
                    .where(eq(users.id, id))
                    .returning();

                return updated[0] ?? null;
            }, { context: 'auth:users-update-pii' });
        }

        const result = await this.db
            .update(users)
            .set(patch)
            .where(eq(users.id, id))
            .returning();

        return result[0] ?? null;
    }

    /**
     * Acquire transaction-scoped advisory lock on an email lookup digest (`pg_advisory_xact_lock`).
     */
    async acquireEmailDigestAdvisoryLock(lookupDigest: Buffer): Promise<void>
    {
        const [k1, k2] = advisoryLockKeysFromDigest(lookupDigest);
        await this.db.execute(sql`SELECT pg_advisory_xact_lock(${k1}::int4, ${k2}::int4)`);
    }

    /**
     * Stage 2 backfill helper: scrub synthetic `deleted-*@deleted.invalid` placeholders on
     * anonymized rows (`deletion = 'deleted'`) to `email = null, email_lookup_digest = null, email_subject_id = null`.
     */
    async scrubDeletedSyntheticEmails(batchSize: number): Promise<number>
    {
        let total = 0;
        const candidateCondition = sql`${users.deletion} = 'deleted' AND ${users.email} LIKE 'deleted-%@deleted.invalid'`;

        for (;;)
        {
            const batch = this.db
                .select({ id: users.id })
                .from(users)
                .where(candidateCondition)
                .orderBy(users.id)
                .limit(batchSize);

            const scrubbed = await this.db
                .update(users)
                .set({ email: null, emailLookupDigest: null, emailSubjectId: null })
                .where(inArray(users.id, batch))
                .returning({ id: users.id });

            total += scrubbed.length;
            if (scrubbed.length < batchSize)
            {
                return total;
            }
        }
    }

    /**
     * Stage 2 backfill helper: find case-insensitive conflict groups among unbackfilled plaintext `users.email` rows.
     */
    async findPlaintextEmailConflictGroups(): Promise<number[][]>
    {
        const rows = await this.db
            .select({ ids: sql<number[]>`array_agg(${users.id} ORDER BY ${users.id})` })
            .from(users)
            .where(sql`${users.email} IS NOT NULL AND ${users.email} !~ '^val_e_[0-9a-hjkmnp-tv-z]{26}$' AND NOT (${users.deletion} = 'deleted' AND ${users.email} LIKE 'deleted-%@deleted.invalid')`)
            .groupBy(sql`lower(btrim(${users.email}))`)
            .having(sql`count(*) > 1`);

        return rows.map(row => row.ids.map(Number));
    }

    /**
     * Stage 2 backfill helper: read a bounded batch of users whose `email` is non-null and not yet tokenized/digested.
     */
    async findUnbackfilledEmailBatch(
        excludedIds: readonly number[],
        batchSize: number,
        afterId: number = 0,
    ): Promise<Array<{ id: number; email: string; emailSubjectId: string | null }>>
    {
        const excludeClause = excludedIds.length > 0
            ? sql` AND NOT (${users.id} = ANY(string_to_array(${excludedIds.join(',')}, ',')::bigint[]))`
            : sql``;

        return await this.db
            .select({
                id: users.id,
                email: sql<string>`${users.email}`,
                emailSubjectId: users.emailSubjectId,
            })
            .from(users)
            .where(sql`${users.id} > ${afterId} AND ${users.email} IS NOT NULL AND (${users.email} !~ '^val_e_[0-9a-hjkmnp-tv-z]{26}$' OR ${users.emailLookupDigest} IS NULL) AND NOT (${users.deletion} = 'deleted' AND ${users.email} LIKE 'deleted-%@deleted.invalid')${excludeClause}`)
            .orderBy(users.id)
            .limit(batchSize);
    }

    /**
     * Stage 2 backfill helper: find an existing user holding `lookupDigest` (to isolate legacy-vs-token conflicts).
     */
    async findHolderIdsByLookupDigest(lookupDigest: Buffer): Promise<number[]>
    {
        const rows = await this.db
            .select({ id: users.id })
            .from(users)
            .where(eq(users.emailLookupDigest, lookupDigest))
            .orderBy(users.id);

        return rows.map(row => Number(row.id));
    }

    /**
     * Stage 2 backfill helper: write tokenized email conditionally where `users.email` still equals `expectedEmail`,
     * under the caller's `lockAccount(id)`.
     */
    async backfillProtectedEmailRow(
        id: number,
        expectedEmail: string,
        emailToken: string,
        emailLookupDigest: Buffer,
        emailSubjectId: string,
    ): Promise<boolean>
    {
        const updated = await this.db
            .update(users)
            .set({
                email: emailToken,
                emailLookupDigest,
                emailSubjectId,
            })
            .where(and(eq(users.id, id), eq(users.email, expectedEmail)))
            .returning({ id: users.id });

        return updated.length > 0;
    }

    /**
     * Stage 3 verifier helper: count non-token emails and missing lookup digests on `spfn_auth.users`.
     */
    async countIdentityPiiEmailViolations(): Promise<{ plaintext: number; missingDigests: number }>
    {
        const [row] = await this.db
            .select({
                plaintext: sql<number>`count(*) filter (where ${users.email} is not null and ${users.email} !~ '^val_e_[0-9a-hjkmnp-tv-z]{26}$')`,
                missingDigests: sql<number>`count(*) filter (where ${users.email} is not null and ${users.emailLookupDigest} is null)`,
            })
            .from(users);

        return {
            plaintext: Number(row?.plaintext ?? 0),
            missingDigests: Number(row?.missingDigests ?? 0),
        };
    }

    /**
     * 비밀번호 업데이트
     * Write primary 사용
     */
    async updatePassword(
        id: number,
        passwordHash: AdmittedPasswordHash,
        clearPasswordChangeRequired: boolean = true,
    ) 
    {
        const updateData: Partial<NewUser> = {
            passwordHash,
        };

        if (clearPasswordChangeRequired)
        {
            updateData.passwordChangeRequired = false;
        }

        const result = await this.db
            .update(users)
            .set(updateData)
            .where(eq(users.id, id))
            .returning();

        return result[0] ?? null;
    }

    /**
     * Re-encode the password hash a sign-in has just verified.
     *
     * Conditional on the stored hash still being `verifiedHash`: a password
     * change or reset that lands between the verification and this statement
     * has replaced it, and writing the re-encoded old password over the new one
     * would make the old password work again. Zero rows means there is nothing
     * left to re-encode, and is not an error. Called under the account lock
     * (`lockAccount`); the hash it writes was computed before the lock.
     * Write primary 사용
     */
    async replaceVerifiedPasswordHash(id: number, verifiedHash: string, passwordHash: AdmittedPasswordHash): Promise<boolean>
    {
        const result = await this.db
            .update(users)
            .set({ passwordHash })
            .where(and(eq(users.id, id), eq(users.passwordHash, verifiedHash)))
            .returning({ id: users.id });

        return result.length > 0;
    }

    /**
     * 마지막 로그인 시간 업데이트
     * Write primary 사용
     */
    async updateLastLogin(id: number)
    {
        const result = await this.db
            .update(users)
            .set({
                lastLoginAt: new Date(),
            })
            .where(eq(users.id, id))
            .returning();

        return result[0] ?? null;
    }

    /**
     * 사용자 삭제
     * Write primary 사용
     */
    async deleteById(id: number)
    {
        const result = await this.db
            .delete(users)
            .where(eq(users.id, id))
            .returning();

        return result[0] ?? null;
    }

    /**
     * Minimal user data 조회 (auth session용)
     * Read replica 사용
     *
     * @param userId - User ID
     * @returns Minimal user data
     */
    async fetchMinimalUserData(userId: number)
    {
        const user = await this.readDb
            .select({
                id: users.id,
                publicId: users.publicId,
                email: users.email,
                username: users.username,
                emailVerifiedAt: users.emailVerifiedAt,
                phoneVerifiedAt: users.phoneVerifiedAt,
                passwordHash: users.passwordHash,
            })
            .from(users)
            .where(eq(users.id, userId))
            .limit(1)
            .then(rows => rows[0] ?? null);

        if (!user)
        {
            throw new NotFoundError({ message: '[@spfn/auth] User not found' });
        }

        return {
            userId: user.id,
            publicId: user.publicId,
            email: user.email,
            username: user.username,
            isEmailVerified: !!user.emailVerifiedAt,
            isPhoneVerified: !!user.phoneVerifiedAt,
            hasPassword: !!user.passwordHash,
        };
    }

    /**
     * Full user data 조회 (user profile용)
     * Read replica 사용
     *
     * @param userId - User ID
     * @returns Full user data
     */
    async fetchFullUserData(userId: number)
    {
        const user = await this.readDb
            .select({
                id: users.id,
                publicId: users.publicId,
                email: users.email,
                username: users.username,
                emailVerifiedAt: users.emailVerifiedAt,
                phoneVerifiedAt: users.phoneVerifiedAt,
                lastLoginAt: users.lastLoginAt,
                createdAt: users.createdAt,
                updatedAt: users.updatedAt,
            })
            .from(users)
            .where(eq(users.id, userId))
            .limit(1)
            .then(rows => rows[0] ?? null);

        if (!user)
        {
            throw new EntityNotFoundError({ resource: 'users', id: userId });
        }

        return {
            userId: user.id,
            publicId: user.publicId,
            email: user.email,
            username: user.username,
            isEmailVerified: !!user.emailVerifiedAt,
            isPhoneVerified: !!user.phoneVerifiedAt,
            lastLoginAt: user.lastLoginAt,
            createdAt: user.createdAt,
            updatedAt: user.updatedAt,
        };
    }
}

// Default instance export
export const usersRepository = new UsersRepository();
