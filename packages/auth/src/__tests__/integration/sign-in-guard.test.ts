/**
 * @spfn/auth - the app's sign-in guard (#361): `createAuthLifecycle({ signIn: { admit, settled } })`
 *
 * Each row names what would go unnoticed without it.
 *
 * 1. a sign-in channel that skips the guard — every channel, read from
 *    `DeviceRegistrationChannelSchema`, plus `mfa/verify` and `deletion/cancel` —
 *    and a refusal the auth client restores without the app's `details.code`
 *    (#459), so the page shows a generic failure for every refusal
 * 2. an app lock signing owners out as their keys expire (rotation, renewal)
 * 3. the refusal as a password oracle, or by its cost an account oracle
 * 4. a limit that is not a limit under concurrent attempts
 * 5. failures lost to a rollback (a route-wide `Transactional()` returning)
 * 6. sign-ins that escape a recorder that failed, and refusals whose report
 *    could not be written leaving nothing to find them by
 * 7. the second factor: a refusal between the 202 and `mfa/verify`, `succeeded`
 *    reported once, a step-up's typo counted as a sign-in failure
 * 8. the address the app is told: a spoofed `X-Forwarded-For`, or the 202's
 *    address standing in for `mfa/verify`'s
 * 9. `deletion/cancel` as a password oracle for a refused account
 * 10. an app that did not turn the guard on paying for it
 * 11. a history that omits exactly the attempts that were refused: the
 *     deciding `admit`, the package's refusal of an account on every channel,
 *     a passkey assertion that fails for a known credential, and at
 *     `mfa/verify`'s completion a budget locked mid-attempt — the moment an
 *     attack is under way — or a challenge another request spent first
 * 12. a refusal told for a sign-in that was not refused: one a caller's
 *     transaction caught and committed past (OAuth's contended retry, whose
 *     second run succeeds)
 * 13. the package's own refusal of an account (disabled, pending deletion,
 *     purged) as a password oracle on `/login` and `deletion/cancel` (#364):
 *     by its answer, by a comparison against another hash, or by a statement
 *     the wrong password does not send
 * 14. the owner's one channel for that refusal lost: `settled` told
 *     `credential` for the right password, so the app cannot tell the owner why
 * 15. that reason rebuilding the oracle: a lockout counted from `settled`, by
 *     stage, that fires after a wrong fifth password on a refused account and
 *     not after the right one
 * 16. a limit on attempts that does not bound the comparisons (#478): eight
 *     concurrent wrong passwords, each past a first `admit` that read the
 *     count before any wrote it, all compared against the account's hash
 * 18. the README's worked example as an existence oracle (#486): its policy
 *     answering an account's sixth wrong password otherwise than an unknown
 *     identifier's — and the README's printed example edited away from the
 *     code this row runs, or given a block that names no path, so no fixture
 *     stands for it (the text rows read no database and run without one)
 * 19. the worked example's count of an email by each of its case spellings
 *     (#486): the package resolves them all to one account, so a count per
 *     spelling no longer bounds the guesses at it
 * 20. the README's opening guard snippet edited away from code that compiles
 *     against the worked example's exports: the account-keyed guard put back,
 *     or `user: null` let through
 * 21. the worked example's lift that clears nothing, or that reads the account
 *     instead of taking its lock before it clears the counts
 * 22. a terminal's sign-in the guard cannot tell from a phone's (#524): a
 *     narrowed device link's attempt without its `reach` — at the deciding
 *     `admit` and in a refusal at collection — or every link's attempt with
 *     one; the README's recipe run as printed
 *
 * The app's side is what the README tells an app to write: a repository
 * extending `BaseRepository` whose writes join the package's transaction.
 * Its table lives in a schema of this file's own — but for rows 18 and 19,
 * which run the README's worked example from `fixtures/readme-sign-in-guard`,
 * its tables where the README puts them.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { Hono } from 'hono';
import postgres from 'postgres';
import { readdirSync, readFileSync } from 'node:fs';
import { BlockList, isIPv4 } from 'node:net';
import { join, resolve } from 'node:path';
import { and, desc, eq, sql } from 'drizzle-orm';
import { generateKeyPair as generateJoseKeyPair, SignJWT, createRemoteJWKSet } from 'jose';

import { setupTestDb, teardownTestDb, clearTables, getTestDb, isDatabaseAvailable } from '../helpers/db';
import { enableBinding, FixtureAuthenticator } from '../helpers/webauthn-fixture';
import { restoredByAuthApi } from '../helpers/auth-api-restore';
import {
    accountDeletionRequests,
    deviceLinks,
    mfaAttemptBudgets,
    mfaChallenges,
    mfaTotp,
    userInvitations,
    userPublicKeys,
    users,
    verificationCodes,
} from '@/server/entities';
import { configureChannels } from '@/server/lib/channels-config';
import { generateClientToken, generateKeyPair } from '@/server/lib/crypto';
import { hashCredential } from '@/server/lib/link-credentials';
import { decodeBase32, hotp, totpStep } from '@/server/lib/totp';
import { authenticate } from '@/server/middleware/authenticate';
import { authDeviceRegisteredEvent, authLoginEvent, DeviceRegistrationChannelSchema, mfaLockedEvent } from '@/server/events';
import type { SignInAdmission, SignInAdmitCall, SignInAttempt, SignInOutcome } from '@/server/lib/sign-in-guard';

// The remote JWKS fetch is the only part of native sign-in that leaves the
// process; everything else about the id_token is verified for real.
vi.mock('jose', async (importOriginal) =>
{
    const actual = await importOriginal<typeof import('jose')>();

    return { ...actual, createRemoteJWKSet: vi.fn() };
});

const sendEmail = vi.fn().mockResolvedValue({ success: true });

vi.mock('@spfn/notification/server', async (importOriginal) =>
{
    const actual = await importOriginal<typeof import('@spfn/notification/server')>();

    return {
        ...actual,
        sendEmail: (...args: unknown[]) => sendEmail(...args),
        sendSMS: vi.fn().mockResolvedValue({ success: true }),
    };
});

// Row 3 reads which hash every comparison was made against.
const { verifyPassword } = vi.hoisted(() => ({ verifyPassword: vi.fn() }));

vi.mock('@/server/helpers/password', async (importOriginal) =>
{
    const actual = await importOriginal<typeof import('@/server/helpers/password')>();
    verifyPassword.mockImplementation(actual.verifyPassword);

    return { ...actual, verifyPassword };
});

const { BaseRepository, getDatabase, getTransactionContext } = await import('@spfn/core/db');
const { mainAuthRouter } = await import('@/server/routes');
const { registerRoutes } = await import('@spfn/core/route');
const { ErrorHandler, resetMemoryRateLimitStore } = await import('@spfn/core/middleware');
const { initializeAuth } = await import('@/server/services/rbac.service');
const { getRoleByName } = await import('@/server/services/role.service');
const { settleLinkMail } = await import('@/server/lib/link-mail-delivery');
const { configureSignIn, resetSignInGuardForTests } = await import('@/server/lib/sign-in-guard');
const { mfaChallengesRepository, usersRepository } = await import('@/server/repositories');
const { getDummyPasswordHash, hashPassword } = await import('@/server/helpers/password');
const { registerOAuthProvider } = await import('@/server/lib/oauth');
const { createOAuthState, generateOAuthNonce } = await import('@/server/lib/oauth/state');
const { oauthCallbackService } = await import('@/server/services/oauth.service');
const { oauthNativeService } = await import('@/server/services/oauth-native.service');
const { requestAccountDeletionService } = await import('@/server/services/account-deletion.service');
const { AccountBusyError, SignInRefusedError } = await import('@spfn/auth/errors');
const { authLogger } = await import('@/server/logger');

const dbAvailable = await isDatabaseAvailable();

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const CLIENT_TYPE_HEADER = 'x-test-client-type';
const ATTESTED_IP_HEADER = 'x-spfn-proxy-client-ip';
const PASSWORD = 'SecurePassword123!';
const WRONG_PASSWORD = 'NotThePassword123!';
const NEW_PASSWORD = 'BrandNewPassword456!';
const GOOGLE_ISS = 'https://accounts.google.com';
const NATIVE_CLIENT_ID = 'ios.example.com';
const RP_ID = 'localhost';
const ORIGIN = 'http://localhost:3000';
const LOCKED = { refuse: { code: 'LOCKED' } };

/** One row of the app's sign-in history, as the app's repository stores it. */
interface HistoryRow
{
    user_id: number | null;
    channel: string;
    stage: string;
    result: string;
    reason: string | null;
    key_id: string | null;
    ip: string | null;
    web_proxy: boolean;
}

/** The app's repository: its writes join whatever transaction the package holds. */
class SignInHistoryRepository extends BaseRepository
{
    async record(outcome: SignInOutcome): Promise<void>
    {
        await this.db.execute(sql`insert into sign_in_guard_test.history
            (user_id, channel, stage, result, reason, key_id, ip, web_proxy)
            values (${outcome.user?.id ?? null}, ${outcome.channel}, ${outcome.stage}, ${outcome.result},
                ${outcome.result === 'failed' ? outcome.reason : null}, ${outcome.keyId ?? null},
                ${outcome.ip ?? null}, ${outcome.webProxy})`);
    }

    /**
     * Failures at the stage where the credential is judged, whatever the
     * reason: the policy's "after five", as the README's `failuresSinceLift`.
     */
    async credentialStageFailures(userId: number): Promise<number>
    {
        const [row] = await this.db.execute<{ count: number }>(sql`select count(*)::int as count
            from sign_in_guard_test.history where user_id = ${userId} and result = 'failed' and stage = 'credential'`);

        return row!.count;
    }
}

const history = new SignInHistoryRepository();

/**
 * The app's count of attempts, read and then written in two statements, as a
 * count kept in a table of the app's own is: the account lock is what makes
 * two attempts take turns at it.
 */
class SignInAttemptsRepository extends BaseRepository
{
    async count(userId: number): Promise<number>
    {
        const [row] = await this.db.execute<{ count: number }>(sql`select count
            from sign_in_guard_test.attempts where user_id = ${userId}`);

        return row?.count ?? 0;
    }

    async write(userId: number, count: number): Promise<void>
    {
        await this.db.execute(sql`insert into sign_in_guard_test.attempts (user_id, count) values (${userId}, ${count})
            on conflict (user_id) do update set count = excluded.count`);
    }
}

const attempts = new SignInAttemptsRepository();

/**
 * The README's worked example, "lock after five attempts": each of its blocks
 * is one of these modules, text for text (row 18), and rows 18, 19 and 21 run
 * it. The README's opening guard snippet is `server.config.opening.ts` (row
 * 20). Only the temporary passwords' repository, which the README names and
 * does not show, is not a block.
 */
const README_EXAMPLE = resolve(__dirname, '../fixtures/readme-sign-in-guard');
const { signInPolicy: readmeSignInPolicy } = await import('../fixtures/readme-sign-in-guard/src/server/sign-in-policy');
const { signInAttemptsRepository: readmeAttempts } = await import('../fixtures/readme-sign-in-guard/src/server/repositories/sign-in-history.repository');
const { liftSignInLock } = await import('../fixtures/readme-sign-in-guard/src/server/services/sign-in-lock.service');
// The account lock the lift takes: the fixture imports `@spfn/auth/server` as an app does, from dist.
const { usersRepository: appUsersRepository } = await import('@spfn/auth/server');

/** A fenced block of the README, and the path its first line names if it names one. */
interface ReadmeBlock
{
    path: string | undefined;
    text: string;
}

/** The fenced blocks under the README heading that starts with `heading`, up to the next `####` heading. */
function readmeBlocks(heading: string): ReadmeBlock[]
{
    const readme = readFileSync(resolve(__dirname, '../../../README.md'), 'utf8');
    const section = readme.split(`\n${heading}`)[1]!.split('\n#### ')[0]!;

    return [...section.matchAll(/```\w*\n([\s\S]*?)```/g)]
        .map(([, text]) => ({ path: /^\/\/ (\S+)\n/.exec(text!)?.[1], text: text! }));
}

/** The fixture modules that stand for a block: those whose first line names their own path. */
function readmeExampleFixtures(): Map<string, string>
{
    return new Map(readdirSync(README_EXAMPLE, { recursive: true, encoding: 'utf8' })
        .filter(path => path.endsWith('.ts'))
        .map(path => [path, readFileSync(join(README_EXAMPLE, path), 'utf8')] as const)
        .filter(([path, text]) => text.startsWith(`// ${path}\n`)));
}

/** What the guard does in the current row; the guard itself is stated once per row. */
const policy: {
    admit: (attempt: SignInAttempt, call: SignInAdmitCall) => Promise<SignInAdmission>;
    settled: (outcome: SignInOutcome) => Promise<void>;
} = {
    admit: async () => undefined,
    settled: outcome => history.record(outcome),
};

const guard = {
    admit: (attempt: SignInAttempt, call: SignInAdmitCall) => policy.admit(attempt, call),
    settled: (outcome: SignInOutcome) => policy.settled(outcome),
};

/** The app's policy: refuse after five failures recorded at the credential stage. */
async function lockAfterFive(attempt: SignInAttempt): Promise<SignInAdmission>
{
    return attempt.user && await history.credentialStageFailures(attempt.user.id) >= 5 ? LOCKED : undefined;
}

function deferred(): { promise: Promise<void>; resolve: () => void }
{
    let resolve!: () => void;
    const promise = new Promise<void>((settle) =>
    {
        resolve = settle;
    });

    return { promise, resolve };
}

/** Released once `count` callers have arrived. */
function barrier(count: number): { arrive: () => void; passed: Promise<void> }
{
    const all = deferred();
    let arrived = 0;

    return {
        arrive: () =>
        {
            arrived += 1;

            if (arrived === count)
            {
                all.resolve();
            }
        },
        passed: all.promise,
    };
}

describe.skipIf(!dbAvailable)('the sign-in guard (#361)', () =>
{
    let app: Hono;
    let observer: ReturnType<typeof postgres>;
    let jwksPrivateKey: CryptoKey;
    let testIndex = 0;
    let clientIp: string;

    beforeAll(async () =>
    {
        await setupTestDb();
        // passkeyLogin and invitations are off unless the app states them (#475).
        configureChannels({ passkeyLogin: true, invitations: true });
        process.env.SPFN_AUTH_SESSION_SECRET = 'test-secret-key-for-testing-only-min-32-chars';
        process.env.SPFN_AUTH_VERIFICATION_TOKEN_SECRET = 'test-verification-token-secret-min-32-chars';
        process.env.SPFN_APP_URL = 'https://app.example.com';
        process.env.SPFN_AUTH_PASSKEY_RP_ID = RP_ID;
        process.env.SPFN_AUTH_PASSKEY_ORIGINS = ORIGIN;
        process.env.SPFN_AUTH_TOKEN_ENCRYPTION_KEYS = `v1:${Buffer.alloc(32, 7).toString('base64')}`;

        // `clientType` and `proxyClientIp` are what proxy-guard sets on a request
        // it verified as the Next.js proxy's; the headers stand in for that verdict.
        app = new Hono();
        app.use('*', async (c, next) =>
        {
            const declared = c.req.header(CLIENT_TYPE_HEADER);
            const attested = c.req.header(ATTESTED_IP_HEADER);

            if (declared)
            {
                c.set('clientType', declared);
            }

            if (declared && attested)
            {
                c.set('proxyClientIp', attested);
            }

            await next();
        });
        registerRoutes(app, mainAuthRouter, [{ name: authenticate.name, handler: authenticate.handler }]);
        app.onError(ErrorHandler());

        await getTestDb().execute(sql`drop schema if exists sign_in_guard_test cascade`);
        await getTestDb().execute(sql`create schema sign_in_guard_test`);
        await getTestDb().execute(sql`create table sign_in_guard_test.history (
            id serial primary key, user_id bigint, channel text not null, stage text not null, result text not null,
            reason text, key_id text, ip text, web_proxy boolean not null)`);
        await getTestDb().execute(sql`create table sign_in_guard_test.attempts (user_id bigint primary key, count int not null)`);
        // The README's worked example's tables, where its entities put them.
        await getTestDb().execute(sql`drop table if exists sign_in_history, sign_in_attempts`);
        await getTestDb().execute(sql`create table sign_in_history (
            id serial primary key, user_id bigint, channel text not null, stage text not null, result text not null,
            reason text, ip text, web_proxy boolean not null, at timestamptz not null default now())`);
        await getTestDb().execute(sql`create table sign_in_attempts (identifier text primary key, attempts integer not null)`);

        // `setupTestDb` points DATABASE_URL at the test database.
        observer = postgres(process.env.DATABASE_URL!, { max: 1 });
        await observer`select 1`;
    });

    afterAll(async () =>
    {
        resetSignInGuardForTests();
        await observer.end();
        await getTestDb().execute(sql`drop schema if exists sign_in_guard_test cascade`);
        await getTestDb().execute(sql`drop table if exists sign_in_history, sign_in_attempts`);
        delete process.env.SPFN_AUTH_PASSKEY_RP_ID;
        delete process.env.SPFN_AUTH_PASSKEY_ORIGINS;
        delete process.env.SPFN_AUTH_TOKEN_ENCRYPTION_KEYS;
        await teardownTestDb();
    });

    beforeEach(async () =>
    {
        await clearTables(getTestDb());
        await getTestDb().execute(sql`truncate sign_in_guard_test.history, sign_in_guard_test.attempts, sign_in_history, sign_in_attempts`);
        resetMemoryRateLimitStore();
        await initializeAuth();
        sendEmail.mockClear();
        verifyPassword.mockClear();

        testIndex += 1;
        clientIp = `198.51.102.${testIndex & 0xff}`;

        policy.admit = async () => undefined;
        policy.settled = outcome => history.record(outcome);
        resetSignInGuardForTests();
        configureSignIn(guard);

        const pair = await generateJoseKeyPair('RS256');
        jwksPrivateKey = pair.privateKey;
        vi.mocked(createRemoteJWKSet).mockReturnValue((async () => pair.publicKey) as never);
        vi.stubEnv('SPFN_AUTH_GOOGLE_NATIVE_CLIENT_IDS', NATIVE_CLIENT_ID);
    });

    afterEach(() =>
    {
        vi.useRealTimers();
        vi.unstubAllEnvs();
    });

    // ========================================================================
    // Driving the router
    // ========================================================================

    interface RequestOptions
    {
        authorization?: string;
        userAgent?: string;
        /** Through the trusted proxy, which attests this address. */
        attestedIp?: string;
        forwardedFor?: string;
    }

    async function post(path: string, body: unknown, options: RequestOptions = {}): Promise<Response>
    {
        const headers: Record<string, string> = {
            ...JSON_HEADERS,
            'x-forwarded-for': options.forwardedFor ?? clientIp,
            'user-agent': options.userAgent ?? 'SignInGuardSuite/1.0',
        };

        if (options.authorization)
        {
            headers.Authorization = options.authorization;
        }

        if (options.attestedIp)
        {
            headers[CLIENT_TYPE_HEADER] = 'web';
            headers[ATTESTED_IP_HEADER] = options.attestedIp;
        }

        const response = await app.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
        await settleLinkMail();

        return response;
    }

    function deviceKeyBody()
    {
        const key = generateKeyPair('ES256');

        return { publicKey: key.publicKey, keyId: key.keyId, fingerprint: key.fingerprint, algorithm: key.algorithm };
    }

    async function seedUser(email: string, roleName = 'user')
    {
        const role = await getRoleByName(roleName);
        const [row] = await getTestDb().insert(users).values({
            email,
            passwordHash: await hashPassword(PASSWORD),
            emailVerifiedAt: new Date(),
            roleId: role!.id,
        }).returning();

        return row!;
    }

    function login(email: string, password: string, options: RequestOptions = {}, key = deviceKeyBody())
    {
        return post('/_auth/login', { email, password, ...key }, options);
    }

    /** A password sign-in that has to succeed, and the session it holds. */
    async function signIn(email: string, options: RequestOptions = {})
    {
        const key = generateKeyPair('ES256');
        const response = await login(email, PASSWORD, options, {
            publicKey: key.publicKey, keyId: key.keyId, fingerprint: key.fingerprint, algorithm: key.algorithm,
        });

        expect(response.status).toBe(200);

        return {
            key,
            authorization: `Bearer ${generateClientToken({ keyId: key.keyId }, key.privateKey, 'ES256', { expiresIn: '5m' })}`,
        };
    }

    async function keyRow(keyId: string)
    {
        const [row] = await getTestDb().select().from(userPublicKeys).where(eq(userPublicKeys.keyId, keyId)).limit(1);

        return row;
    }

    async function userByEmail(email: string)
    {
        const [row] = await getTestDb().select().from(users).where(eq(users.email, email)).limit(1);

        return row;
    }

    /** The app's history, read from a connection of its own: only what committed. */
    async function committedHistory(): Promise<HistoryRow[]>
    {
        return await observer<HistoryRow[]>`select user_id::int as user_id, channel, stage, result, reason, key_id, ip, web_proxy
            from sign_in_guard_test.history order by id`;
    }

    /** The token from the most recent mail of a template. */
    function emailedToken(template: string): string
    {
        const sent = sendEmail.mock.calls.filter(([arg]) => arg?.template === template);
        const call = sent[sent.length - 1];

        if (!call)
        {
            throw new Error(`no ${template} email was sent`);
        }

        return new URL(call[0].data.confirmUrl).searchParams.get('token')!;
    }

    /** @returns the body without the envelope's per-request id, for comparing two answers */
    async function expectRefused(response: Response): Promise<unknown>
    {
        const restored = await restoredByAuthApi(response.clone());
        const { error: { requestId: _requestId, ...envelope }, ...body } = await response.json();

        expect(response.status).toBe(403);
        expect(envelope).toMatchObject({ code: 'SignInRefusedError' });
        expect(body).toMatchObject({ details: { code: 'LOCKED' } });
        expect(restored).toBeInstanceOf(SignInRefusedError);
        expect((restored as InstanceType<typeof SignInRefusedError>).details).toEqual({ code: 'LOCKED' });

        return { ...body, error: envelope };
    }

    async function expectRefusedService(run: Promise<unknown>): Promise<void>
    {
        const error = await run.then(() => null, (thrown: unknown) => thrown);

        expect(error).toBeInstanceOf(SignInRefusedError);
        expect((error as InstanceType<typeof SignInRefusedError>).details).toMatchObject({ code: 'LOCKED' });
    }

    function refuseEveryone(): void
    {
        policy.admit = async () => LOCKED;
    }

    function codeFor(secret: string): string
    {
        return hotp(decodeBase32(secret), totpStep(Date.now()));
    }

    /** Enrol TOTP on `email`; the confirmation's step is forgotten so the next code is spendable. */
    async function enrolTotp(email: string): Promise<{ secret: string; authorization: string; recoveryCodes: string[] }>
    {
        const { authorization } = await signIn(email);
        const secret = (await (await post('/_auth/mfa/totp/enroll', {}, { authorization })).json()).secret as string;
        const confirmed = await post('/_auth/mfa/totp/confirm', { code: codeFor(secret) }, { authorization });

        expect(confirmed.status).toBe(200);
        await forgetUsedStep();

        return { secret, authorization, recoveryCodes: (await confirmed.json()).recoveryCodes };
    }

    async function forgetUsedStep(): Promise<void>
    {
        await getTestDb().update(mfaTotp).set({ lastUsedStep: null });
    }

    /** A sign-in from a new device of an enrolled account: the 202's challenge and key. */
    async function openChallenge(email: string, options: RequestOptions = {})
    {
        const key = deviceKeyBody();
        const response = await login(email, PASSWORD, options, key);

        expect(response.status).toBe(202);

        return { challenge: (await response.json()).challenge.secret as string, keyId: key.keyId };
    }

    /** A passkey registered on `email`'s account, and the history emptied of the sign-in that did it. */
    async function registerPasskey(email: string): Promise<FixtureAuthenticator>
    {
        const { authorization } = await signIn(email);
        const authenticator = await FixtureAuthenticator.create();
        const registration = (await (await post('/_auth/passkeys/register/options', {}, { authorization })).json()).challenge;
        expect((await post('/_auth/passkeys/register/verify', {
            response: authenticator.attest({ challenge: registration, origin: ORIGIN, rpId: RP_ID }),
        }, { authorization })).status).toBe(200);
        await getTestDb().execute(sql`truncate sign_in_guard_test.history`);

        return authenticator;
    }

    async function passkeyLogin(authenticator: FixtureAuthenticator, origin = ORIGIN, key = deviceKeyBody())
    {
        const challenge = (await (await post('/_auth/passkeys/login/options', {})).json()).challenge;

        return await post('/_auth/passkeys/login/verify', {
            response: authenticator.assert({ challenge, origin, rpId: RP_ID, counter: 1 }),
            ...key,
        });
    }

    async function challengeRow(keyId: string)
    {
        const [row] = await getTestDb().select().from(mfaChallenges).where(eq(mfaChallenges.keyId, keyId));

        return row;
    }

    function capture<TPayload>(event: { subscribe: (handler: (payload: TPayload) => void) => () => void }): { seen: TPayload[]; stop: () => void }
    {
        const seen: TPayload[] = [];

        return { seen, stop: event.subscribe(payload => void seen.push(payload)) };
    }

    function afterCommitCallbacks(): Promise<void>
    {
        return new Promise(resolve => setTimeout(resolve, 40));
    }

    // ========================================================================
    // Row 1 — every sign-in channel goes through the guard
    // ========================================================================

    /**
     * Each driver sets its channel up with the guard admitting, then refuses
     * everyone and makes the attempt: the answer has to be the app's refusal,
     * and the key it presented must not be usable.
     */
    const CHANNEL_DRIVERS: Record<string, () => Promise<void>> = {
        register: async () =>
        {
            const email = 'register@test.com';
            await post('/_auth/codes', { target: email, targetType: 'email', purpose: 'registration' });
            const [code] = await getTestDb().select().from(verificationCodes)
                .where(and(eq(verificationCodes.target, email), eq(verificationCodes.purpose, 'registration')))
                .orderBy(desc(verificationCodes.createdAt)).limit(1);
            const verified = await post('/_auth/codes/verify', { target: email, targetType: 'email', code: code!.code, purpose: 'registration' });
            const { verificationToken } = await verified.json();
            const key = deviceKeyBody();

            refuseEveryone();
            await expectRefused(await post('/_auth/register', { email, verificationToken, password: PASSWORD, ...key }));

            expect(await keyRow(key.keyId)).toBeUndefined();
            expect(await userByEmail(email)).toBeUndefined();
        },
        'signup-link': async () =>
        {
            const email = 'signup@test.com';
            expect((await post('/_auth/signup/email', { email })).status).toBe(200);
            const { setupSecret } = await (await post('/_auth/signup/email/confirm', { token: emailedToken('signup-link') })).json();
            const key = deviceKeyBody();

            refuseEveryone();
            await expectRefused(await post('/_auth/signup/password', { setupSecret, password: PASSWORD, ...key }));

            expect(await keyRow(key.keyId)).toBeUndefined();
            expect(await userByEmail(email)).toBeUndefined();
        },
        invitation: async () =>
        {
            const inviter = await seedUser('inviter@test.com', 'admin');
            const userRole = await getRoleByName('user');
            const token = '33333333-3333-4333-8333-333333333333';
            await getTestDb().insert(userInvitations).values({
                email: 'invited@test.com',
                tokenHash: hashCredential(token),
                roleId: userRole!.id,
                invitedBy: inviter.id,
                status: 'pending',
                expiresAt: new Date(Date.now() + 86_400_000),
            });
            const key = deviceKeyBody();

            refuseEveryone();
            await expectRefused(await post('/_auth/invitations/accept', { token, password: PASSWORD, ...key }));

            expect(await keyRow(key.keyId)).toBeUndefined();
            expect(await userByEmail('invited@test.com')).toBeUndefined();
        },
        password: async () =>
        {
            await seedUser('password@test.com');
            const key = deviceKeyBody();

            refuseEveryone();
            await expectRefused(await login('password@test.com', PASSWORD, {}, key));

            expect(await keyRow(key.keyId)).toBeUndefined();
        },
        oauth: async () =>
        {
            registerOAuthProvider({
                id: 'superself',
                isEnabled: () => true,
                pkce: 'S256',
                getAuthUrl: (state: string) => `https://mock.example.com/auth?state=${state}`,
                exchangeCodeForTokens: async () => ({ accessToken: 'a', refreshToken: 'r', expiresIn: 3600 }),
                getUserInfo: async () => ({ providerUserId: 'oauth-guard-1', email: 'oauth@test.com', emailVerified: true }),
            });
            const key = generateKeyPair('ES256');
            const nonce = generateOAuthNonce();
            const state = await createOAuthState({
                provider: 'superself', returnUrl: '/', publicKey: key.publicKey, keyId: key.keyId,
                fingerprint: key.fingerprint, algorithm: 'ES256', nonce,
            });

            refuseEveryone();
            await expectRefusedService(oauthCallbackService({ provider: 'superself', code: 'c', state, expectedNonce: [nonce], ip: clientIp }));

            expect(await keyRow(key.keyId)).toBeUndefined();
        },
        'oauth-native': async () =>
        {
            const key = generateKeyPair('ES256');
            const idToken = await new SignJWT({ email: 'native@test.com', email_verified: true, nonce: key.fingerprint })
                .setProtectedHeader({ alg: 'RS256' }).setIssuer(GOOGLE_ISS).setAudience(NATIVE_CLIENT_ID)
                .setSubject('native-guard-1').setIssuedAt().setExpirationTime('5m').sign(jwksPrivateKey);

            refuseEveryone();
            await expectRefusedService(oauthNativeService({
                provider: 'google', idToken, nonce: key.fingerprint, publicKey: key.publicKey, keyId: key.keyId,
                fingerprint: key.fingerprint, algorithm: 'ES256', ip: clientIp,
            }));

            expect(await keyRow(key.keyId)).toBeUndefined();
        },
        'device-code': async () =>
        {
            await seedUser('device@test.com');
            const { authorization } = await signIn('device@test.com');
            const device = deviceKeyBody();
            const { deviceCode, userCode } = await (await post('/_auth/device/start', device)).json();
            expect((await post('/_auth/device/approve', { userCode }, { authorization })).status).toBe(200);

            refuseEveryone();
            await expectRefused(await post('/_auth/device/poll', { deviceCode }));

            expect(await keyRow(device.keyId)).toBeUndefined();
        },
        'device-link': async () =>
        {
            await seedUser('link@test.com');
            const { authorization } = await signIn('link@test.com');
            const { linkId, userCode } = await (await post('/_auth/device/link/issue', {}, { authorization })).json();
            const device = deviceKeyBody();
            const { deviceCode, matchNumber } = await (await post('/_auth/device/link/redeem', { userCode, ...device })).json();
            expect((await post('/_auth/device/link/confirm', { linkId, choice: matchNumber }, { authorization })).status).toBe(200);

            refuseEveryone();
            await expectRefused(await post('/_auth/device/link/poll', { deviceCode }));

            expect(await keyRow(device.keyId)).toBeUndefined();
        },
        'password-reset': async () =>
        {
            await seedUser('reset@test.com');
            expect((await post('/_auth/password/reset', { email: 'reset@test.com' })).status).toBe(200);
            const { setupSecret } = await (await post('/_auth/password/reset/confirm', { token: emailedToken('password-reset') })).json();
            const key = deviceKeyBody();

            refuseEveryone();
            await expectRefused(await post('/_auth/password/reset/complete', { setupSecret, password: NEW_PASSWORD, ...key }));

            expect(await keyRow(key.keyId)).toBeUndefined();
        },
        passkey: async () =>
        {
            await seedUser('passkey@test.com');
            const { authorization } = await signIn('passkey@test.com');
            const authenticator = await FixtureAuthenticator.create();
            const registration = (await (await post('/_auth/passkeys/register/options', {}, { authorization })).json()).challenge;
            expect((await post('/_auth/passkeys/register/verify', {
                response: authenticator.attest({ challenge: registration, origin: ORIGIN, rpId: RP_ID }),
            }, { authorization })).status).toBe(200);
            const challenge = (await (await post('/_auth/passkeys/login/options', {})).json()).challenge;
            const key = deviceKeyBody();

            refuseEveryone();
            await expectRefused(await post('/_auth/passkeys/login/verify', {
                response: authenticator.assert({ challenge, origin: ORIGIN, rpId: RP_ID, counter: 1 }),
                ...key,
            }));

            expect(await keyRow(key.keyId)).toBeUndefined();
        },
        'mfa-verify': async () =>
        {
            await seedUser('second@test.com');
            const { secret } = await enrolTotp('second@test.com');
            const { challenge, keyId } = await openChallenge('second@test.com');

            refuseEveryone();
            await expectRefused(await post('/_auth/mfa/verify', { challenge, code: codeFor(secret) }));

            expect((await keyRow(keyId))!.isActive).toBe(false);
        },
        'deletion-cancel': async () =>
        {
            const owner = await seedUser('cancel@test.com');
            await requestAccountDeletionService(owner.id, { requestedBy: 'admin' });

            refuseEveryone();
            await expectRefused(await post('/_auth/deletion/cancel', { email: 'cancel@test.com', password: PASSWORD }));

            expect((await userByEmail('cancel@test.com'))!.deletion).toBe('pending');
        },
    };

    /** Read from the schema the key service's `channel` is typed by, so a new channel without a driver fails. */
    const SIGN_IN_DOORS = [
        ...DeviceRegistrationChannelSchema.anyOf.map(literal => literal.const as string).filter(channel => channel !== 'renewal'),
        'mfa-verify',
        'deletion-cancel',
    ];

    it.each(SIGN_IN_DOORS)('row 1 — %s: a refusing admit answers SignInRefusedError and leaves no usable key', async (door) =>
    {
        const drive = CHANNEL_DRIVERS[door];

        expect(drive, `no driver for sign-in channel ${door}; add one to CHANNEL_DRIVERS`).toBeDefined();

        await drive!();

        // Told once, committed: on a channel that creates the account the
        // refused account was never created, and the record names none.
        const creates = ['register', 'signup-link', 'invitation'].includes(door);
        expect((await committedHistory()).filter(row => row.result === 'failed')).toMatchObject([{
            channel: door === 'mfa-verify' ? 'password' : door,
            stage: door === 'mfa-verify' ? 'second-factor' : 'credential',
            reason: 'refused',
            ...(creates ? { user_id: null } : {}),
        }]);
    });

    it.each([
        ['{}', {}],
        ['{ refuse: {} }', { refuse: {} }],
        ['an empty code', { refuse: { code: '' } }],
        ['a code of 65 characters', { refuse: { code: 'L'.repeat(65) } }],
        ['a message as the code', { refuse: { code: 'Locked until 2026-11-21 for user@example.com' } }],
    ])('row 1b — admit answers %s: 500, no session, nothing of the answer in the body', async (_name, answer) =>
    {
        await seedUser('malformed@test.com');
        policy.admit = async () => answer as SignInAdmission;
        const key = deviceKeyBody();

        const response = await login('malformed@test.com', PASSWORD, {}, key);

        expect(response.status).toBe(500);
        expect(await response.text()).not.toMatch(/LLLL|user@example\.com/);
        expect(await keyRow(key.keyId)).toBeUndefined();
    });

    // ========================================================================
    // Row 2 — rotation and renewal are not sign-ins
    // ========================================================================

    it('row 2 — a refusing admit leaves keys/rotate and session/renew working, and is never asked', async () =>
    {
        await seedUser('owner@test.com');
        const session = await signIn('owner@test.com', { attestedIp: '192.0.2.20' });
        const authenticator = await FixtureAuthenticator.create();
        const options = (await (await post('/_auth/passkeys/register/options', {}, { authorization: session.authorization, attestedIp: '192.0.2.20' })).json()).challenge;
        expect((await post('/_auth/passkeys/register/verify', {
            response: authenticator.attest({ challenge: options, origin: ORIGIN, rpId: RP_ID }),
        }, { authorization: session.authorization, attestedIp: '192.0.2.20' })).status).toBe(200);
        expect((await enableBinding(
            (path, body) => post(path, body, { authorization: session.authorization, attestedIp: '192.0.2.20' }),
            authenticator,
            { origin: ORIGIN, rpId: RP_ID },
        )).status).toBe(200);

        const asked: SignInAttempt[] = [];
        policy.admit = async (attempt) =>
        {
            asked.push(attempt);

            return LOCKED;
        };

        const renewed = generateKeyPair('ES256');
        const renewChallenge = (await (await post('/_auth/session/renew/options', {}, { authorization: session.authorization, attestedIp: '192.0.2.20' })).json()).challenge;
        const renewal = await post('/_auth/session/renew/verify', {
            response: authenticator.assert({ challenge: renewChallenge, origin: ORIGIN, rpId: RP_ID, counter: 2 }),
            publicKey: renewed.publicKey, keyId: renewed.keyId, fingerprint: renewed.fingerprint, algorithm: renewed.algorithm,
        }, { authorization: session.authorization, attestedIp: '192.0.2.20' });

        expect(renewal.status).toBe(200);
        expect((await keyRow(renewed.keyId))!.isActive).toBe(true);

        const rotated = generateKeyPair('ES256');
        const renewedAuthorization = `Bearer ${generateClientToken({ keyId: renewed.keyId }, renewed.privateKey, 'ES256', { expiresIn: '5m' })}`;
        const rotation = await post('/_auth/keys/rotate', {
            publicKey: rotated.publicKey, keyId: rotated.keyId, fingerprint: rotated.fingerprint, algorithm: rotated.algorithm,
        }, { authorization: renewedAuthorization, attestedIp: '192.0.2.20' });

        expect(rotation.status).toBe(200);
        expect((await keyRow(rotated.keyId))!.isActive).toBe(true);
        expect(asked).toEqual([]);
        expect((await committedHistory()).filter(row => row.key_id === renewed.keyId || row.key_id === rotated.keyId)).toEqual([]);
    });

    // ========================================================================
    // Row 3 — the refusal is neither a password nor an account oracle
    // ========================================================================

    it('row 3 — a refused account: right and wrong password answer alike, only the dummy hash is compared, as for an unknown identifier', async () =>
    {
        const owner = await seedUser('refused@test.com');
        policy.admit = async attempt => attempt.user?.id === owner.id ? LOCKED : undefined;
        const takeCalls = () =>
        {
            const calls = [...verifyPassword.mock.calls];
            verifyPassword.mockClear();

            return calls;
        };
        const dummy = await getDummyPasswordHash();

        const right = await login('refused@test.com', PASSWORD);
        const rightBody = await expectRefused(right);
        const rightCalls = takeCalls();

        const wrong = await login('refused@test.com', WRONG_PASSWORD);
        const wrongBody = await expectRefused(wrong);
        const wrongCalls = takeCalls();

        const unknown = await login('nobody@test.com', PASSWORD);
        expect(unknown.status).toBe(401);
        const unknownCalls = takeCalls();

        expect(wrongBody).toEqual(rightBody);
        expect(rightCalls.map(([, hash]) => hash)).toEqual([dummy]);
        expect(wrongCalls.map(([, hash]) => hash)).toEqual([dummy]);
        expect(unknownCalls.map(([, hash]) => hash)).toEqual([dummy]);
    });

    // ========================================================================
    // Row 4 — five is five for a sign-in that would get in
    // ========================================================================

    it('row 4 — "refuse after five": concurrent wrong attempts and a right one, held by gates — every failure recorded, no session after the fifth', async () =>
    {
        const owner = await seedUser('limit@test.com');

        for (let failure = 1; failure <= 4; failure++)
        {
            expect((await login('limit@test.com', WRONG_PASSWORD, { forwardedFor: `192.0.2.${failure}` })).status).toBe(401);
        }
        resetMemoryRateLimitStore();

        // Four requests: three wrong passwords and the right one. Each takes
        // its first admit — four failures recorded, so admitted — and none is
        // compared until all four have. The right one then waits until a wrong
        // one has written the fifth failure, under the account lock, not yet
        // committed: it reaches the lock behind it, and its deciding admit sees
        // five. The gates hold the comparison, where no lock is held.
        const contenders = ['wrong-a', 'wrong-b', 'wrong-c', 'right'];
        const firstAdmits = barrier(contenders.length);
        const fifthWritten = deferred();
        const compare = verifyPassword.getMockImplementation()!;
        onTestFinished(() => void verifyPassword.mockImplementation(compare));

        verifyPassword.mockImplementation(async (password: string, hash: string) =>
        {
            firstAdmits.arrive();
            await firstAdmits.passed;

            if (password === PASSWORD)
            {
                await fifthWritten.promise;
            }

            return await compare(password, hash);
        });
        policy.admit = lockAfterFive;
        policy.settled = async (outcome) =>
        {
            await history.record(outcome);

            if (outcome.result === 'failed' && await history.credentialStageFailures(owner.id) === 5)
            {
                fifthWritten.resolve();
            }
        };

        const rightKey = deviceKeyBody();
        const answers = await Promise.all(contenders.map((name, index) => login(
            'limit@test.com',
            name === 'right' ? PASSWORD : WRONG_PASSWORD,
            { userAgent: name, forwardedFor: `192.0.2.${10 + index}` },
            name === 'right' ? rightKey : deviceKeyBody(),
        )));

        for (const answer of answers)
        {
            await expectRefused(answer);
        }

        expect(await keyRow(rightKey.keyId)).toBeUndefined();
        const failures = (await committedHistory()).filter(row => row.result === 'failed');
        expect(failures.filter(row => row.reason === 'credential')).toHaveLength(7);
        expect((await committedHistory()).filter(row => row.result === 'succeeded')).toEqual([]);

        // Afterwards the right password is refused before it is compared.
        await expectRefused(await login('limit@test.com', PASSWORD, { forwardedFor: '192.0.2.30' }));
        expect(await getTestDb().select().from(userPublicKeys).where(eq(userPublicKeys.userId, owner.id))).toEqual([]);
    });

    // ========================================================================
    // Row 5 — a failure survives its 401
    // ========================================================================

    it('row 5 — a wrong password: the app\'s record is committed and readable from another connection, and the answer is 401', async () =>
    {
        const owner = await seedUser('failure@test.com');
        const key = deviceKeyBody();

        const answer = await login('failure@test.com', WRONG_PASSWORD, {}, key);

        expect(answer.status).toBe(401);
        expect(await committedHistory()).toMatchObject([
            { user_id: owner.id, channel: 'password', stage: 'credential', result: 'failed', reason: 'credential', key_id: key.keyId },
        ]);
    });

    // ========================================================================
    // Row 6 — a recorder that throws stops the sign-in
    // ========================================================================

    it('row 6 — settled throws on a success: 500, the key is not live, no auth.login', async () =>
    {
        await seedUser('recorder@test.com');
        policy.settled = async (outcome) =>
        {
            if (outcome.result === 'succeeded')
            {
                throw new Error('the history store is down');
            }
        };
        const logins = capture(authLoginEvent);
        const key = deviceKeyBody();

        const answer = await login('recorder@test.com', PASSWORD, {}, key);
        await afterCommitCallbacks();
        logins.stop();

        expect(answer.status).toBe(500);
        expect(await keyRow(key.keyId)).toBeUndefined();
        expect(logins.seen).toEqual([]);
    });

    it('row 6b — settled throws on every failure at mfa/verify: the budget is still spent and locked, announced once, and the right code is refused', async () =>
    {
        const owner = await seedUser('budget@test.com');
        const { secret } = await enrolTotp('budget@test.com');
        const { challenge, keyId } = await openChallenge('budget@test.com');
        const locks = capture(mfaLockedEvent);
        policy.settled = async (outcome) =>
        {
            if (outcome.result === 'failed')
            {
                throw new Error('the history store is down');
            }

            await history.record(outcome);
        };

        for (let guess = 0; guess < 20; guess++)
        {
            resetMemoryRateLimitStore();
            expect((await post('/_auth/mfa/verify', { challenge, code: String(100000 + guess) })).status).toBe(500);
        }
        resetMemoryRateLimitStore();
        const right = await post('/_auth/mfa/verify', { challenge, code: codeFor(secret) });
        await afterCommitCallbacks();
        locks.stop();

        const [budget] = await getTestDb().select().from(mfaAttemptBudgets).where(eq(mfaAttemptBudgets.userId, owner.id));
        expect(budget?.lockedUntil).toBeTruthy();
        expect(right.status).toBe(500);
        expect((await keyRow(keyId))!.isActive).toBe(false);
        expect(locks.seen).toHaveLength(1);
    });

    /**
     * Until a statement on this database waits on a lock: asked back to back,
     * no clock between the questions.
     */
    async function untilAStatementWaitsOnALock(): Promise<void>
    {
        for (let asked = 0; asked < 1_000; asked++)
        {
            const [row] = await getTestDb().execute(sql`select count(*)::int as waiting from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'`) as unknown as Array<{ waiting: number }>;

            if (row!.waiting > 0)
            {
                return;
            }
        }

        expect.fail('no statement waited on a lock');
    }

    it('row 6c — a refusal report that cannot be written after the rollback: the 403 stands, and the package logs the attempt', async () =>
    {
        const owner = await seedUser('lost@test.com');
        const authenticator = await registerPasskey('lost@test.com');
        const busy = deviceKeyBody();
        const throwing = deviceKeyBody();
        const logged = vi.spyOn(authLogger.service, 'error');
        const release = deferred();
        let holder: Promise<unknown> | null = null;

        // Another writer queues for the account's lock while the session's
        // transaction decides — ahead of the report, which asks only after the
        // rollback — and holds it until the refusal is answered: the report's
        // wait runs out first, whatever the clocks do.
        policy.admit = async () =>
        {
            if (getTransactionContext() && !holder)
            {
                holder = observer.begin(async (tx) =>
                {
                    await tx`select id from spfn_auth.users where id = ${owner.id} for update`;
                    await release.promise;
                });
                await untilAStatementWaitsOnALock();
            }

            return LOCKED;
        };

        try
        {
            await expectRefused(await passkeyLogin(authenticator, ORIGIN, busy));
        }
        finally
        {
            release.resolve();
            await holder;
        }

        policy.settled = async () =>
        {
            throw new Error('the history store is down');
        };
        await expectRefused(await passkeyLogin(authenticator, ORIGIN, throwing));

        const lines = logged.mock.calls.filter(([message]) => message.startsWith('A refused sign-in was not told'));
        logged.mockRestore();
        const attempt = { channel: 'passkey', stage: 'credential', reason: 'refused', userId: String(owner.id) };
        expect(lines).toEqual([
            [expect.any(String), expect.any(AccountBusyError), { ...attempt, keyId: busy.keyId }],
            [expect.any(String), expect.objectContaining({ message: 'the history store is down' }), { ...attempt, keyId: throwing.keyId }],
        ]);
        expect(await committedHistory()).toEqual([]);
    }, 30_000);

    // ========================================================================
    // Row 7 — the second factor
    // ========================================================================

    it('row 7a — refused between the 202 and mfa/verify: the refusal, the challenge unspent, nothing announced; let in again, the same challenge verifies', async () =>
    {
        await seedUser('between@test.com');
        const { secret } = await enrolTotp('between@test.com');
        const { challenge, keyId } = await openChallenge('between@test.com');
        const logins = capture(authLoginEvent);
        const devices = capture(authDeviceRegisteredEvent);

        refuseEveryone();
        await expectRefused(await post('/_auth/mfa/verify', { challenge, code: codeFor(secret) }));
        await afterCommitCallbacks();

        expect((await challengeRow(keyId))!.verifiedAt).toBeNull();
        expect((await keyRow(keyId))!.isActive).toBe(false);
        expect(logins.seen).toEqual([]);
        expect(devices.seen).toEqual([]);

        policy.admit = async () => undefined;
        const verified = await post('/_auth/mfa/verify', { challenge, code: codeFor(secret) });
        await afterCommitCallbacks();
        logins.stop();
        devices.stop();

        expect(verified.status).toBe(200);
        expect(logins.seen).toHaveLength(1);
    });

    it('row 7c — admit refuses only under the lock at mfa/verify: the deciding call refuses, the key stays inactive, the challenge unspent, the refusal told', async () =>
    {
        const owner = await seedUser('decide2@test.com');
        const { secret } = await enrolTotp('decide2@test.com');
        const { challenge, keyId } = await openChallenge('decide2@test.com');
        await getTestDb().execute(sql`truncate sign_in_guard_test.history`);
        policy.admit = async (attempt, call) => attempt.stage === 'second-factor' && call === 'deciding' ? LOCKED : undefined;

        await expectRefused(await post('/_auth/mfa/verify', { challenge, code: codeFor(secret) }));

        expect((await keyRow(keyId))!.isActive).toBe(false);
        expect((await challengeRow(keyId))!.verifiedAt).toBeNull();
        expect(await committedHistory()).toMatchObject([
            { user_id: owner.id, channel: 'password', stage: 'second-factor', result: 'failed', reason: 'refused', key_id: keyId },
        ]);
        expect(await committedHistory()).toHaveLength(1);
    });

    it('row 7b — challenged at the 202, succeeded once at verification; a wrong verify proof is reported, a wrong step-up proof is not', async () =>
    {
        await seedUser('second@test.com');
        const { secret, authorization } = await enrolTotp('second@test.com');
        await getTestDb().execute(sql`truncate sign_in_guard_test.history`);

        const { challenge, keyId } = await openChallenge('second@test.com');
        expect(await committedHistory()).toMatchObject([{ result: 'challenged', stage: 'credential', key_id: keyId }]);

        expect((await post('/_auth/mfa/verify', { challenge, code: '000000' })).status).toBe(401);
        expect((await post('/_auth/mfa/step-up', { code: '000000' }, { authorization })).status).toBe(401);
        expect((await post('/_auth/mfa/verify', { challenge, code: codeFor(secret) })).status).toBe(200);

        expect(await committedHistory()).toMatchObject([
            { result: 'challenged', stage: 'credential', key_id: keyId },
            { result: 'failed', reason: 'secondFactor', stage: 'second-factor', channel: 'password', key_id: keyId },
            { result: 'succeeded', stage: 'second-factor', channel: 'password', key_id: keyId },
        ]);
        expect(await committedHistory()).toHaveLength(3);
    });

    // ========================================================================
    // Row 8 — the address the app is told
    // ========================================================================

    it('row 8 — behind the proxy the attested address reaches settled and a spoofed X-Forwarded-For does not; mfa/verify reports its own', async () =>
    {
        await seedUser('address@test.com');
        const { secret } = await enrolTotp('address@test.com');
        await getTestDb().execute(sql`truncate sign_in_guard_test.history`);

        const { challenge } = await openChallenge('address@test.com', { attestedIp: '192.0.2.40', forwardedFor: '203.0.113.66' });
        expect((await post('/_auth/mfa/verify', { challenge, code: codeFor(secret) }, { attestedIp: '192.0.2.41', forwardedFor: '203.0.113.67' })).status).toBe(200);

        expect(await committedHistory()).toMatchObject([
            { result: 'challenged', ip: '192.0.2.40', web_proxy: true },
            { result: 'succeeded', ip: '192.0.2.41', web_proxy: true },
        ]);
    });

    // ========================================================================
    // Row 9 — deletion/cancel on a refused account
    // ========================================================================

    it('row 9 — deletion/cancel on a refused account answers the refusal alike for the right and a wrong password, and cancels nothing', async () =>
    {
        const owner = await seedUser('cancel@test.com');
        await requestAccountDeletionService(owner.id, { requestedBy: 'admin' });
        refuseEveryone();

        const right = await expectRefused(await post('/_auth/deletion/cancel', { email: 'cancel@test.com', password: PASSWORD }));
        const wrong = await expectRefused(await post('/_auth/deletion/cancel', { email: 'cancel@test.com', password: WRONG_PASSWORD }));

        expect(wrong).toEqual(right);
        expect((await userByEmail('cancel@test.com'))!.deletion).toBe('pending');
        expect((await getTestDb().select().from(accountDeletionRequests))[0]!.status).toBe('pending');
    });

    // ========================================================================
    // Row 11 — every decided refusal is told, committed
    // ========================================================================

    it('row 11a — the deciding admit refuses a right password: one committed refused row, though the row admit wrote rolled back', async () =>
    {
        const owner = await seedUser('decide@test.com');
        const key = deviceKeyBody();
        policy.admit = async (attempt, call) =>
        {
            if (call !== 'deciding')
            {
                return undefined;
            }

            // Written inside the session's transaction: it goes with the session.
            await history.record({ ...attempt, result: 'failed', reason: 'refused' });

            return LOCKED;
        };

        await expectRefused(await login('decide@test.com', PASSWORD, {}, key));

        expect(await committedHistory()).toMatchObject([
            { user_id: owner.id, channel: 'password', stage: 'credential', result: 'failed', reason: 'refused', key_id: key.keyId },
        ]);
        expect(await committedHistory()).toHaveLength(1);
    });

    it('row 11b — a refused passkey sign-in, under the route\'s transaction: one committed refused row', async () =>
    {
        const owner = await seedUser('pk-locked@test.com');
        const authenticator = await registerPasskey('pk-locked@test.com');
        const key = deviceKeyBody();

        refuseEveryone();
        await expectRefused(await passkeyLogin(authenticator, ORIGIN, key));

        expect(await committedHistory()).toEqual([expect.objectContaining({
            user_id: owner.id, channel: 'passkey', result: 'failed', reason: 'refused', key_id: key.keyId,
        })]);
    });

    it('row 11c — a suspended account signs in by passkey and by web OAuth: one accountDisabled row each', async () =>
    {
        const owner = await seedUser('pk-suspended@test.com');
        const authenticator = await registerPasskey('pk-suspended@test.com');
        registerOAuthProvider({
            id: 'superself',
            isEnabled: () => true,
            pkce: 'S256',
            getAuthUrl: (state: string) => `https://mock.example.com/auth?state=${state}`,
            exchangeCodeForTokens: async () => ({ accessToken: 'a', refreshToken: 'r', expiresIn: 3600 }),
            getUserInfo: async () => ({ providerUserId: 'oauth-suspended-1', email: 'oauth-suspended@test.com', emailVerified: true }),
        });
        const key = generateKeyPair('ES256');
        const callback = async () =>
        {
            const nonce = generateOAuthNonce();
            const state = await createOAuthState({
                provider: 'superself', returnUrl: '/', publicKey: key.publicKey, keyId: key.keyId,
                fingerprint: key.fingerprint, algorithm: 'ES256', nonce,
            });

            return await oauthCallbackService({ provider: 'superself', code: 'c', state, expectedNonce: [nonce], ip: clientIp });
        };
        await callback();
        const oauthOwner = (await userByEmail('oauth-suspended@test.com'))!;
        await getTestDb().execute(sql`truncate sign_in_guard_test.history`);
        await getTestDb().update(users).set({ status: 'suspended' });

        expect((await passkeyLogin(authenticator)).status).toBe(403);
        await expect(callback()).rejects.toThrow();

        expect(await committedHistory()).toMatchObject([
            { user_id: owner.id, channel: 'passkey', result: 'failed', reason: 'accountDisabled' },
            { user_id: oauthOwner.id, channel: 'oauth', result: 'failed', reason: 'accountDisabled', key_id: key.keyId },
        ]);
        expect(await committedHistory()).toHaveLength(2);
    });

    it('row 11d — a passkey assertion that fails: one credential row for a known credential, none for an unknown one', async () =>
    {
        const owner = await seedUser('pk-wrong@test.com');
        const authenticator = await registerPasskey('pk-wrong@test.com');
        const key = deviceKeyBody();

        expect((await passkeyLogin(authenticator, 'https://elsewhere.example.com', key)).status).toBe(401);
        expect((await passkeyLogin(await FixtureAuthenticator.create())).status).toBe(401);

        expect(await committedHistory()).toEqual([expect.objectContaining({
            user_id: owner.id, channel: 'passkey', stage: 'credential', result: 'failed', reason: 'credential', key_id: key.keyId,
        })]);
    });

    it('row 11e — suspended between the steps: mfa/verify, a device-code poll and a reset completion each leave one accountDisabled row', async () =>
    {
        const second = await seedUser('second@test.com');
        const { secret } = await enrolTotp('second@test.com');
        const { challenge } = await openChallenge('second@test.com');

        const approver = await seedUser('device@test.com');
        const { authorization } = await signIn('device@test.com');
        const device = deviceKeyBody();
        const { deviceCode, userCode } = await (await post('/_auth/device/start', device)).json();
        expect((await post('/_auth/device/approve', { userCode }, { authorization })).status).toBe(200);

        const resetter = await seedUser('reset@test.com');
        expect((await post('/_auth/password/reset', { email: 'reset@test.com' })).status).toBe(200);
        const { setupSecret } = await (await post('/_auth/password/reset/confirm', { token: emailedToken('password-reset') })).json();
        const resetKey = deviceKeyBody();

        await getTestDb().execute(sql`truncate sign_in_guard_test.history`);
        await getTestDb().update(users).set({ status: 'suspended' });

        expect((await post('/_auth/mfa/verify', { challenge, code: codeFor(secret) })).status).toBe(401);
        expect((await post('/_auth/device/poll', { deviceCode })).status).toBe(403);
        expect((await post('/_auth/password/reset/complete', { setupSecret, password: NEW_PASSWORD, ...resetKey })).status).not.toBe(200);

        expect(await committedHistory()).toMatchObject([
            { user_id: second.id, channel: 'password', stage: 'second-factor', result: 'failed', reason: 'accountDisabled' },
            { user_id: approver.id, channel: 'device-code', result: 'failed', reason: 'accountDisabled', key_id: device.keyId },
            { user_id: resetter.id, channel: 'password-reset', result: 'failed', reason: 'accountDisabled', key_id: resetKey.keyId },
        ]);
        expect(await committedHistory()).toHaveLength(3);
    });

    it('row 11f — the budget locks between a judged right code and the completion: 429, the key inactive, one secondFactorLocked row', async () =>
    {
        const { usersRepository } = await import('@/server/repositories');
        const owner = await seedUser('late-lock@test.com');
        const { secret } = await enrolTotp('late-lock@test.com');
        const { challenge, keyId } = await openChallenge('late-lock@test.com');
        await getTestDb().execute(sql`truncate sign_in_guard_test.history`);
        const lockAccount = usersRepository.lockAccount.bind(usersRepository);
        let first = true;

        // The completion's lock is the first one taken: concurrent wrong
        // proofs reach the package's limit just before it.
        const spy = vi.spyOn(usersRepository, 'lockAccount').mockImplementation(async (userId: number) =>
        {
            if (first)
            {
                first = false;
                const lockedUntil = new Date(Date.now() + 15 * 60_000);
                await getTestDb().insert(mfaAttemptBudgets).values({ userId, failedAt: [new Date()], lockedUntil })
                    .onConflictDoUpdate({ target: mfaAttemptBudgets.userId, set: { lockedUntil } });
            }

            return await lockAccount(userId);
        });

        const response = await post('/_auth/mfa/verify', { challenge, code: codeFor(secret) });
        spy.mockRestore();

        expect(response.status).toBe(429);
        expect((await keyRow(keyId))!.isActive).toBe(false);
        expect(await committedHistory()).toMatchObject([
            { user_id: owner.id, channel: 'password', stage: 'second-factor', result: 'failed', reason: 'secondFactorLocked', key_id: keyId },
        ]);
        expect(await committedHistory()).toHaveLength(1);
    });

    it('row 11g — one challenge completed at once by a TOTP code and a recovery code: one session, one secondFactor row for the other', async () =>
    {
        const owner = await seedUser('twice@test.com');
        const { secret, recoveryCodes } = await enrolTotp('twice@test.com');
        const { challenge, keyId } = await openChallenge('twice@test.com');
        await getTestDb().execute(sql`truncate sign_in_guard_test.history`);
        const both = barrier(2);

        // Both requests are past the challenge's entry check before either
        // completes: each proof is right, and the challenge is spent once.
        // Held at the challenge's read, before the first admit: no lock is
        // held there yet, and both requests pass it before either takes one.
        const firstRead = mfaChallengesRepository.findByHash.bind(mfaChallengesRepository);
        vi.spyOn(mfaChallengesRepository, 'findByHash').mockImplementation(async (hash) =>
        {
            const row = await firstRead(hash);
            both.arrive();
            await both.passed;

            return row;
        });
        onTestFinished(() => void vi.mocked(mfaChallengesRepository.findByHash).mockRestore());

        const answers = await Promise.all([
            post('/_auth/mfa/verify', { challenge, code: codeFor(secret) }),
            post('/_auth/mfa/verify', { challenge, recoveryCode: recoveryCodes[0] }),
        ]);

        expect(answers.map(answer => answer.status).sort()).toEqual([200, 401]);
        expect((await keyRow(keyId))!.isActive).toBe(true);
        expect(await committedHistory()).toMatchObject([
            { user_id: owner.id, stage: 'second-factor', result: 'succeeded', key_id: keyId },
            { user_id: owner.id, channel: 'password', stage: 'second-factor', result: 'failed', reason: 'secondFactor', key_id: keyId },
        ]);
        expect(await committedHistory()).toHaveLength(2);
    });

    // ========================================================================
    // Row 12 — told only once the refusal is the answer
    // ========================================================================

    it('row 12 — a refusal a caller\'s transaction catches: nothing told when it commits, told once when it rolls back', async () =>
    {
        const { runInTransaction } = await import('@spfn/core/db');
        registerOAuthProvider({
            id: 'superself',
            isEnabled: () => true,
            pkce: 'S256',
            getAuthUrl: (state: string) => `https://mock.example.com/auth?state=${state}`,
            exchangeCodeForTokens: async () => ({ accessToken: 'a', refreshToken: 'r', expiresIn: 3600 }),
            getUserInfo: async () => ({ providerUserId: 'oauth-caught-1', email: 'caught@test.com', emailVerified: true }),
        });
        const callback = async () =>
        {
            const key = generateKeyPair('ES256');
            const nonce = generateOAuthNonce();
            const state = await createOAuthState({
                provider: 'superself', returnUrl: '/', publicKey: key.publicKey, keyId: key.keyId,
                fingerprint: key.fingerprint, algorithm: 'ES256', nonce,
            });

            return await oauthCallbackService({ provider: 'superself', code: 'c', state, expectedNonce: [nonce], ip: clientIp });
        };
        await callback();
        await getTestDb().execute(sql`truncate sign_in_guard_test.history`);
        refuseEveryone();

        await runInTransaction(async () =>
        {
            await expectRefusedService(callback());
        });
        expect(await committedHistory()).toEqual([]);

        await runInTransaction(async () =>
        {
            await expectRefusedService(callback());
            throw new Error('the caller fails for its own reason');
        }).catch(() => null);
        expect(await committedHistory()).toMatchObject([{ channel: 'oauth', result: 'failed', reason: 'refused' }]);
        expect(await committedHistory()).toHaveLength(1);
    });

    // ========================================================================
    // Row 10 — no option, no cost
    // ========================================================================

    /** What one request sent to the database, in order: each statement's text, its parameters bound rather than inlined. */
    async function statementSequence(request: () => Promise<Response>): Promise<{ status: number; seen: string[] }>
    {
        const client = (getDatabase() as unknown as { $client: { options: { debug: unknown } } }).$client;
        const seen: string[] = [];
        const original = client.options.debug;
        client.options.debug = (_connection: number, query: string) => void seen.push(query.trim().toLowerCase());

        const response = await request().finally(() =>
        {
            client.options.debug = original;
        });

        return { status: response.status, seen };
    }

    /** What one request sent to the database, by kind. */
    async function statementsOf(request: () => Promise<Response>): Promise<{ status: number; data: number; locks: number; begins: number; savepoints: number }>
    {
        const { status, seen } = await statementSequence(request);
        const control = /^(begin|commit|rollback|savepoint|release|set local)/;

        return {
            status,
            data: seen.filter(query => !control.test(query)).length,
            locks: seen.filter(query => query.includes('for no key update')).length,
            begins: seen.filter(query => query.startsWith('begin')).length,
            savepoints: seen.filter(query => query.startsWith('savepoint')).length,
        };
    }

    it('row 10 — without the option a failed and a successful /login send what main sends: no extra query, lock or transaction', async () =>
    {
        resetSignInGuardForTests();
        await seedUser('plain@test.com');

        // Measured on main (dda2e1f4) with the same counter. A failure there
        // also ran inside the route's transaction (begin … rollback), which
        // the route no longer opens: one transaction fewer, nothing more.
        expect(await statementsOf(() => login('plain@test.com', WRONG_PASSWORD)))
            .toEqual({ status: 401, data: 1, locks: 0, begins: 0, savepoints: 0 });
        expect(await statementsOf(() => login('plain@test.com', PASSWORD)))
            .toEqual({ status: 200, data: 10, locks: 1, begins: 1, savepoints: 1 });
        expect(await committedHistory()).toEqual([]);
    });

    // ========================================================================
    // Row 13 — the package's refusal of an account is no password oracle (#364)
    // ========================================================================

    /**
     * One request's answer and what it sent to the database. The answer drops the
     * envelope's per-request id and the stack a non-production server adds: the
     * stack names the line that threw, which no production client sees.
     */
    async function answerAndCost(request: () => Promise<Response>): Promise<{ answer: unknown; cost: unknown }>
    {
        let response!: Response;
        const cost = await statementsOf(async () => response = await request());
        const { error: { requestId: _requestId, ...envelope }, stack: _stack, ...body } = await response.json();

        return { answer: { status: response.status, ...body, error: envelope }, cost };
    }

    /** The hashes `verifyPassword` was given since the last call. */
    function comparedHashes(): string[]
    {
        const hashes = verifyPassword.mock.calls.map(([, hash]) => hash as string);
        verifyPassword.mockClear();

        return hashes;
    }

    const REFUSED_ACCOUNTS = [
        { name: 'suspended', state: { status: 'suspended', deletion: null } },
        { name: 'pending deletion', state: { status: 'active', deletion: 'pending' } },
        { name: 'purged, its hash left by an upgrade', state: { status: 'active', deletion: 'deleted' } },
    ] as const;

    it.each(REFUSED_ACCOUNTS)('row 13a — /login, $name, no guard: the right password answers as a wrong one, compared against the same hash, at the same statements', async ({ state }) =>
    {
        resetSignInGuardForTests();
        const owner = await seedUser('refused@test.com');
        await getTestDb().update(users).set(state).where(eq(users.id, owner.id));

        const right = await answerAndCost(() => login('refused@test.com', PASSWORD));
        const rightHashes = comparedHashes();
        const wrong = await answerAndCost(() => login('refused@test.com', WRONG_PASSWORD));

        expect(wrong.answer).toMatchObject({ status: 401, error: { code: 'InvalidCredentialsError' } });
        expect(right).toEqual(wrong);
        expect(rightHashes).toEqual([owner.passwordHash]);
        expect(comparedHashes()).toEqual([owner.passwordHash]);
        expect(await getTestDb().select().from(userPublicKeys)).toEqual([]);
    });

    it('row 13b — deletion/cancel, a suspended account with nothing pending, no guard: the right password answers as a wrong one, at the same statements', async () =>
    {
        resetSignInGuardForTests();
        const owner = await seedUser('suspended-cancel@test.com');
        await getTestDb().update(users).set({ status: 'suspended' }).where(eq(users.id, owner.id));
        const cancel = (password: string) => () => post('/_auth/deletion/cancel', { email: 'suspended-cancel@test.com', password });

        const right = await answerAndCost(cancel(PASSWORD));
        const rightHashes = comparedHashes();
        const wrong = await answerAndCost(cancel(WRONG_PASSWORD));

        expect(wrong.answer).toMatchObject({ status: 401, error: { code: 'InvalidCredentialsError' } });
        expect(right).toEqual(wrong);
        expect(rightHashes).toEqual([owner.passwordHash]);
        expect(comparedHashes()).toEqual([owner.passwordHash]);
    });

    // ========================================================================
    // Row 14 — settled is where the owner's reason goes
    // ========================================================================

    it('row 14 — with a guard, a refused account answers right and wrong passwords alike, and settled is told why only for the right one', async () =>
    {
        const suspended = await seedUser('told-suspended@test.com');
        const pending = await seedUser('told-pending@test.com');
        await getTestDb().update(users).set({ status: 'suspended' }).where(eq(users.id, suspended.id));
        await getTestDb().update(users).set({ deletion: 'pending' }).where(eq(users.id, pending.id));

        const right = await answerAndCost(() => login('told-suspended@test.com', PASSWORD));
        const wrong = await answerAndCost(() => login('told-suspended@test.com', WRONG_PASSWORD));
        expect(right).toEqual(wrong);
        expect((await login('told-pending@test.com', PASSWORD)).status).toBe(401);
        const cancelled = await post('/_auth/deletion/cancel', { email: 'told-suspended@test.com', password: PASSWORD });
        expect(cancelled.status).toBe(401);

        expect(await committedHistory()).toMatchObject([
            { user_id: suspended.id, channel: 'password', result: 'failed', reason: 'accountDisabled' },
            { user_id: suspended.id, channel: 'password', result: 'failed', reason: 'credential' },
            { user_id: pending.id, channel: 'password', result: 'failed', reason: 'pendingDeletion' },
            { user_id: suspended.id, channel: 'deletion-cancel', result: 'failed', reason: 'accountDisabled' },
        ]);
        expect(await committedHistory()).toHaveLength(4);
    });

    // ========================================================================
    // Row 15 — a counter read from settled tells no password either
    // ========================================================================

    // deletion/cancel refuses only a disabled account: a pending deletion is
    // its door, and the right password cancels it.
    const COUNTED_REFUSALS = [
        { name: '/login, suspended (accountDisabled)', state: { status: 'suspended' }, door: login },
        { name: '/login, pending deletion (pendingDeletion)', state: { deletion: 'pending' }, door: login },
        {
            name: 'deletion/cancel, suspended (accountDisabled)',
            state: { status: 'suspended' },
            door: (email: string, password: string) => post('/_auth/deletion/cancel', { email, password }),
        },
    ] as const;

    it.each(COUNTED_REFUSALS)('row 15 — $name, "refuse after five": after four wrong passwords the fifth answers alike, right or wrong', async ({ state, door }) =>
    {
        policy.admit = lockAfterFive;
        const fifthAfterFourWrong = async (email: string, candidate: string) =>
        {
            const owner = await seedUser(email);
            await getTestDb().update(users).set(state).where(eq(users.id, owner.id));

            for (let failure = 1; failure <= 4; failure++)
            {
                expect((await door(email, WRONG_PASSWORD)).status).toBe(401);
            }

            return await answerAndCost(() => door(email, candidate));
        };

        const wrong = await fifthAfterFourWrong('wrong-fifth@test.com', 'AnotherWrong123!');
        const right = await fifthAfterFourWrong('right-fifth@test.com', PASSWORD);

        expect(wrong.answer).toMatchObject({ status: 403, error: { code: 'SignInRefusedError' } });
        expect(right).toEqual(wrong);
    });

    // ========================================================================
    // Row 16 — an attempt counted before the comparison bounds the comparisons
    // ========================================================================

    /**
     * Whether a transaction holds the account's lock now: the lock statement,
     * tried from another connection without waiting.
     */
    async function accountLockHeld(userId: number): Promise<boolean>
    {
        return await observer`select id from spfn_auth.users where id = ${userId} for no key update nowait`.then(
            () => false,
            (error: { code?: string }) =>
            {
                expect(error.code).toBe('55P03');

                return true;
            },
        );
    }

    it('row 16 — "refuse past five attempts", counted at the first admit: eight wrong passwords at once compare at most five (#478)', async () =>
    {
        const owner = await seedUser('burst@test.com');
        const BURST = 8;
        const counted = barrier(BURST);
        const firstAdmitsDone = barrier(BURST);
        const compared: string[] = [];
        const compare = verifyPassword.getMockImplementation()!;
        onTestFinished(() => void verifyPassword.mockImplementation(compare));

        // The count is read, then written. Where no lock makes the attempts
        // take turns, every one reads before any writes — the order a burst
        // can always arrange — and is let through on that read.
        policy.admit = async ({ user }, call) =>
        {
            if (call !== 'before-proof' || !user)
            {
                return undefined;
            }

            const before = await attempts.count(user.id);

            if (!await accountLockHeld(user.id))
            {
                counted.arrive();
                await counted.passed;
            }

            await attempts.write(user.id, before + 1);
            firstAdmitsDone.arrive();

            return before + 1 > 5 ? LOCKED : undefined;
        };

        // Every comparison against the account's hash is held open until all
        // eight first admits have answered: none ends before the last attempt
        // is past the point a refusal could have stopped it.
        verifyPassword.mockImplementation(async (password: string, hash: string) =>
        {
            if (hash === owner.passwordHash)
            {
                compared.push(password);
                await firstAdmitsDone.passed;
            }

            return await compare(password, hash);
        });

        const answers = await Promise.all(Array.from({ length: BURST }, (_, index) =>
            login('burst@test.com', WRONG_PASSWORD, { forwardedFor: `192.0.2.${40 + index}` })));

        expect(compared).toHaveLength(5);
        expect(answers.map(answer => answer.status).sort()).toEqual([401, 401, 401, 401, 401, 403, 403, 403]);
        expect(await attempts.count(owner.id)).toBe(BURST);
    });

    // ========================================================================
    // Row 17 — a configured guard sends the same statements for an account and
    // an unknown identifier (not the same work: an account's lock writes a
    // commit record, #486)
    // ========================================================================

    const IDENTIFIER_CHANNELS = [
        { channel: 'password', attempt: (email: string) => login(email, WRONG_PASSWORD) },
        { channel: 'deletion-cancel', attempt: (email: string) => post('/_auth/deletion/cancel', { email, password: WRONG_PASSWORD }) },
    ] as const;

    it.each(IDENTIFIER_CHANNELS)('row 17 — $channel, a guard that does nothing: a wrong password for an account and for an unknown identifier send the same statements, locks included', async ({ attempt }) =>
    {
        await seedUser('known@test.com');
        policy.admit = async () => undefined;
        policy.settled = async () => undefined;

        const known = await statementSequence(() => attempt('known@test.com'));
        const unknown = await statementSequence(() => attempt('nobody@test.com'));

        expect(known.status).toBe(401);
        expect(known.seen.filter(statement => statement.includes('for no key update'))).toHaveLength(2);
        expect(known).toEqual(unknown);
    });

    // Each channel's account is one its right password would get through:
    // a cancel is for a deletion that is pending.
    const MOVED_IDENTIFIER_CHANNELS = [
        { channel: 'password', seed: seedUser, attempt: (email: string) => login(email, PASSWORD) },
        {
            channel: 'deletion-cancel',
            seed: async (email: string) =>
            {
                const owner = await seedUser(email);
                await requestAccountDeletionService(owner.id, { requestedBy: 'admin' });

                return owner;
            },
            attempt: (email: string) => post('/_auth/deletion/cancel', { email, password: PASSWORD }),
        },
    ] as const;

    it.each(MOVED_IDENTIFIER_CHANNELS)('row 17b — $channel, an identifier moved off its account between the read and the lock: the hash compared is that of the account admit was asked about', async ({ seed, attempt }) =>
    {
        const owner = await seed('moving@test.com');
        const asked: (number | null)[] = [];
        policy.admit = async ({ user }, call) =>
        {
            if (call === 'before-proof')
            {
                asked.push(user?.id ?? null);
            }

            return undefined;
        };

        const read = usersRepository.findByEmailOrPhoneOnPrimary.bind(usersRepository);
        vi.spyOn(usersRepository, 'findByEmailOrPhoneOnPrimary').mockImplementationOnce(async (email, phone) =>
        {
            const found = await read(email, phone);
            await getTestDb().update(users).set({ email: 'moved@test.com' }).where(eq(users.id, owner.id));

            return found;
        });
        onTestFinished(() => void vi.mocked(usersRepository.findByEmailOrPhoneOnPrimary).mockRestore());
        comparedHashes();

        expect((await attempt('moving@test.com')).status).toBe(401);
        expect(asked).toEqual([null]);
        expect(comparedHashes()).toEqual([await getDummyPasswordHash()]);
    });

    // ========================================================================
    // Rows 18, 19 and 21 — the README's worked example, as the README prints it
    // ========================================================================

    /** The guard is the worked example's policy, imported from its fixture. */
    function useReadmePolicy(): void
    {
        policy.admit = async (attempt, call) => readmeSignInPolicy.admit!(attempt, call);
        policy.settled = async outcome => readmeSignInPolicy.settled!(outcome);
    }

    it.each(IDENTIFIER_CHANNELS)('row 18 — $channel, the README\'s worked example: six wrong passwords for an account and six for an unknown identifier answer the same statuses (#486)', async ({ attempt }) =>
    {
        await seedUser('known@test.com');
        useReadmePolicy();

        const statuses = async (email: string) =>
        {
            const answered: number[] = [];

            for (let sent = 0; sent < 6; sent += 1)
            {
                answered.push((await attempt(email)).status);
            }

            return answered;
        };

        expect(await statuses('known@test.com')).toEqual([401, 401, 401, 401, 401, 403]);
        expect(await statuses('nobody@test.com')).toEqual([401, 401, 401, 401, 401, 403]);
    });

    it('row 19 — the README\'s worked example: wrong passwords by six case spellings of one account\'s email share one count, five 401s and then a 403 (#486)', async () =>
    {
        await seedUser('known@test.com');
        useReadmePolicy();

        const answered: number[] = [];

        for (const email of ['known@test.com', 'KNOWN@test.com', 'Known@Test.com', 'known@TEST.COM', 'kNoWn@tEsT.cOm', 'KNOWN@TEST.COM'])
        {
            answered.push((await login(email, WRONG_PASSWORD)).status);
        }

        expect(answered).toEqual([401, 401, 401, 401, 401, 403]);
    });

    it('row 21 — the README\'s lift: an account six wrong passwords locked takes the right one once liftSignInLock has taken its lock and then cleared its counts (#486)', async () =>
    {
        const user = await seedUser('known@test.com');
        useReadmePolicy();

        const answered: number[] = [];

        for (let sent = 0; sent < 6; sent += 1)
        {
            answered.push((await login('known@test.com', WRONG_PASSWORD)).status);
        }

        const lockAccount = vi.spyOn(appUsersRepository, 'lockAccount');
        const clear = vi.spyOn(readmeAttempts, 'clear');
        onTestFinished(() =>
        {
            lockAccount.mockRestore();
            clear.mockRestore();
        });

        await liftSignInLock(user.id);

        const liftCalls = [
            ...lockAccount.mock.invocationCallOrder.map(order => ({ order, call: 'lockAccount' })),
            ...clear.mock.invocationCallOrder.map(order => ({ order, call: 'clear' })),
        ].sort((a, b) => a.order - b.order).map(({ call }) => call);

        expect(answered).toEqual([401, 401, 401, 401, 401, 403]);
        expect(liftCalls).toEqual(['lockAccount', 'clear']);
        expect((await login('known@test.com', PASSWORD)).status).toBe(200);
    });

    // ========================================================================
    // Row 22 — a terminal let in by a narrowed device link (#524), told apart
    // by `reach`, with the README's recipe "a terminal only from inside the
    // app's network" as the guard. One trusted proxy hop (vitest.config.ts),
    // so the address is the `X-Forwarded-For` entry the hop wrote.
    //
    // | row | poll | answer | settled |
    // | --- | --- | --- | --- |
    // | G-M | narrowed link, from 10.0.0.5 | 200, the key written | succeeded, with `reach` |
    // | G-R1 | narrowed link, from 203.0.113.9 | 403 TERMINAL_OUTSIDE_NETWORK; no key, the link not spent | failed / refused, with `reach` |
    // | G-R2 | then an ordinary link, from the same address | 200 | succeeded, no `reach` |
    //
    // G-R2 is G-R1's second half rather than a row of its own: alone it
    // passes wherever `reach` is never set, and guards something only beside
    // the refusal it is the counterpart of.
    // | G-D | narrowed link, the account suspended after confirm | 403 AccountDisabledError | failed / accountDisabled, with `reach` |
    // | G-K | narrowed link refused from 203.0.113.9, the issuer cancels, the same poll from 10.0.0.5 | 403, cancel 200, then 400 DeviceLinkExpiredError; no key, the link expired | the first refusal only |
    // ========================================================================

    /** The README's recipe, as printed: a terminal comes in only from inside the network the app runs in. */
    function terminalInsideNetwork(): (attempt: SignInAttempt) => SignInAdmission
    {
        const network = new BlockList();
        network.addSubnet('10.0.0.0', 8, 'ipv4');
        network.addAddress('127.0.0.1', 'ipv4');
        network.addAddress('::1', 'ipv6');

        const inside = (ip: string | undefined): boolean =>
        {
            if (!ip)
            {
                return false;
            }

            const plain = ip.startsWith('::ffff:') && isIPv4(ip.slice(7)) ? ip.slice(7) : ip;

            return network.check(plain, isIPv4(plain) ? 'ipv4' : 'ipv6');
        };

        return attempt => attempt.reach === 'opsTokens' && !inside(attempt.ip)
            ? { refuse: { code: 'TERMINAL_OUTSIDE_NETWORK' } }
            : undefined;
    }

    /** A link issued, redeemed by a terminal's key and confirmed; then the recipe guards, and `settled` is recorded. */
    async function confirmedLink(email: string, issueBody: Record<string, unknown>)
    {
        await seedUser(email);
        const { authorization } = await signIn(email);
        const { linkId, userCode } = await (await post('/_auth/device/link/issue', issueBody, { authorization })).json();
        const device = deviceKeyBody();
        const { deviceCode, matchNumber } = await (await post('/_auth/device/link/redeem', { userCode, ...device })).json();
        expect((await post('/_auth/device/link/confirm', { linkId, choice: matchNumber }, { authorization })).status).toBe(200);

        const outcomes: SignInOutcome[] = [];
        const admit = terminalInsideNetwork();
        policy.admit = async attempt => admit(attempt);
        policy.settled = async (outcome) =>
        {
            outcomes.push(outcome);
        };

        return { authorization, deviceCode, keyId: device.keyId, linkId, outcomes };
    }

    async function linkStatus(linkId: string)
    {
        const [row] = await getTestDb().select({ status: deviceLinks.status }).from(deviceLinks).where(eq(deviceLinks.linkId, linkId));

        return row!.status;
    }

    it('row 22 G-M — a narrowed link polled from inside the network is admitted, and settled is told succeeded with the reach', async () =>
    {
        const { deviceCode, keyId, outcomes } = await confirmedLink('terminal-in@test.com', { reach: 'opsTokens' });

        expect((await post('/_auth/device/link/poll', { deviceCode }, { forwardedFor: '10.0.0.5' })).status).toBe(200);

        expect(await keyRow(keyId)).toBeDefined();
        expect(outcomes).toMatchObject([{ channel: 'device-link', result: 'succeeded', reach: 'opsTokens', ip: '10.0.0.5', keyId }]);
    });

    it('row 22 G-R1, G-R2 — from outside, a narrowed link\'s poll is 403 TERMINAL_OUTSIDE_NETWORK (no key, the link unspent, settled told refused with the reach); an ordinary link\'s is admitted, with no reach', async () =>
    {
        const terminal = await confirmedLink('terminal-out@test.com', { reach: 'opsTokens' });

        const response = await post('/_auth/device/link/poll', { deviceCode: terminal.deviceCode }, { forwardedFor: '203.0.113.9' });
        const body = await response.json();

        expect(response.status).toBe(403);
        expect(body).toMatchObject({ error: { code: 'SignInRefusedError' }, details: { code: 'TERMINAL_OUTSIDE_NETWORK' } });
        expect(await keyRow(terminal.keyId)).toBeUndefined();
        expect(await linkStatus(terminal.linkId)).toBe('approved');
        expect(terminal.outcomes).toMatchObject([{ channel: 'device-link', result: 'failed', reason: 'refused', reach: 'opsTokens', ip: '203.0.113.9' }]);

        const phone = await confirmedLink('phone-out@test.com', {});

        expect((await post('/_auth/device/link/poll', { deviceCode: phone.deviceCode }, { forwardedFor: '203.0.113.9' })).status).toBe(200);
        expect(await keyRow(phone.keyId)).toBeDefined();
        expect(phone.outcomes).toMatchObject([{ channel: 'device-link', result: 'succeeded' }]);
        expect(phone.outcomes[0]).not.toHaveProperty('reach');
    });

    it('row 22 G-D — a narrowed link\'s account suspended after confirm: the poll is refused, and settled is told accountDisabled with the reach', async () =>
    {
        const { deviceCode, keyId, outcomes } = await confirmedLink('terminal-suspended@test.com', { reach: 'opsTokens' });
        await getTestDb().update(users).set({ status: 'suspended' }).where(eq(users.email, 'terminal-suspended@test.com'));

        expect((await post('/_auth/device/link/poll', { deviceCode }, { forwardedFor: '10.0.0.5' })).status).toBe(403);

        expect(await keyRow(keyId)).toBeUndefined();
        expect(outcomes).toMatchObject([{ channel: 'device-link', result: 'failed', reason: 'accountDisabled', reach: 'opsTokens' }]);
    });

    it('row 22 G-K — a terminal refused from outside leaves its link approved; the issuer cancels it, and the same poll from inside registers nothing', async () =>
    {
        const { authorization, deviceCode, keyId, linkId, outcomes } = await confirmedLink('terminal-cancel@test.com', { reach: 'opsTokens' });

        const refused = await post('/_auth/device/link/poll', { deviceCode }, { forwardedFor: '203.0.113.9' });
        expect(refused.status).toBe(403);
        expect(await refused.json()).toMatchObject({ details: { code: 'TERMINAL_OUTSIDE_NETWORK' } });
        expect(await linkStatus(linkId)).toBe('approved');

        expect((await post('/_auth/device/link/cancel', { linkId }, { authorization })).status).toBe(200);

        const retried = await post('/_auth/device/link/poll', { deviceCode }, { forwardedFor: '10.0.0.5' });
        expect(retried.status).toBe(400);
        expect((await retried.json()).error.code).toBe('DeviceLinkExpiredError');
        expect(await keyRow(keyId)).toBeUndefined();
        expect(await linkStatus(linkId)).toBe('expired');
        expect(outcomes).toMatchObject([{ channel: 'device-link', result: 'failed', reason: 'refused', reach: 'opsTokens', ip: '203.0.113.9' }]);
        expect(outcomes).toHaveLength(1);
    });
});

// ============================================================================
// Rows 18 and 20 — the README's guard blocks are the fixture modules, text for
// text; they read no database, so they run without one
// ============================================================================

describe('the README\'s sign-in guard, as printed (#486)', () =>
{
    it('row 18 — each block of the worked example names its path on its first line and is that fixture module, text for text', () =>
    {
        const blocks = readmeBlocks('#### Worked example — lock after five attempts');
        const fixtures = readmeExampleFixtures();

        expect(blocks.filter(({ path }) => !path).map(({ text }) => text), 'a block that names no path').toEqual([]);
        expect(blocks.map(({ path }) => path).sort()).toEqual([...fixtures.keys()].sort());

        for (const { path, text } of blocks)
        {
            expect(text, `the README's ${path}`).toBe(fixtures.get(path!));
        }
    });

    it('row 20 — the opening guard snippet is server.config.opening.ts, text for text', () =>
    {
        const [opening] = readmeBlocks('### The sign-in guard (`signIn`)');

        expect(opening!.text).toBe(readFileSync(join(README_EXAMPLE, 'server.config.opening.ts'), 'utf8'));
    });
});
