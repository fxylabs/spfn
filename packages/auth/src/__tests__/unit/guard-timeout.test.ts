/**
 * SPFN_AUTH_GUARD_TIMEOUT — the session lookup behind the guards (case table G1–G8, N1–N4)
 *
 * Every guard reaches the backend through `getAuthSessionData()`. Unset, the
 * variable leaves that call exactly as it was; set, the call carries
 * `.timeout(ms)`, and a lookup that outlives it is an error the guard throws —
 * an outage is not a sign-out. G3, G4 and N1 run the real client from
 * `@spfn/core/nextjs` against a fake `fetch`; the rest stub `authApi` to see
 * which call was made.
 *
 * The lookup is made only for a visitor whose session cookie unseals, so every
 * G row sends one, sealed for real; the N rows (#548) are the visitor without.
 */

import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApi } from '@spfn/core/nextjs';

import { SessionRenewalRequiredError } from '../../errors';
import { authEnvSchema } from '../../config/schema';
import { sealSession, type SessionData } from '../../server/lib/session';
import { generateKeyPair } from '../../server/lib/crypto';
import { COOKIE_NAMES } from '../../server/lib/config';

const SESSION = { role: { name: 'admin' }, permissions: [{ name: 'user:read' }] };
const SECRET = 'test-secret-with-at-least-32-characters-for-security-testing';

const seams = vi.hoisted(() => ({
    /** The jar `next/headers` answers with, for `getSession()` and the client's forwarded cookies. */
    jar: new Map<string, string>(),
}));

vi.mock('next/headers.js', () => ({
    cookies: async () => ({
        get: (name: string) => (seams.jar.has(name) ? { name, value: seams.jar.get(name)! } : undefined),
        getAll: () => [...seams.jar].map(([name, value]) => ({ name, value })),
    }),
    headers: async () => new Headers(),
}));

beforeEach(async () =>
{
    vi.stubEnv('SPFN_AUTH_SESSION_SECRET', SECRET);
    seams.jar = await signedInJar();
});

afterEach(() =>
{
    vi.useRealTimers();
    vi.unstubAllEnvs();
    // resetModules keeps `doMock` registrations: a guard row's stubbed
    // getSession would otherwise answer for the cookie jar in every later row.
    vi.doUnmock('../../nextjs/session-helpers');
    vi.resetModules();
    vi.restoreAllMocks();
});

describe('getAuthSessionData and SPFN_AUTH_GUARD_TIMEOUT', () =>
{
    it('G1 unset, the backend answers: the session, through the call without .timeout', async () =>
    {
        const route = stubRoute(async () => SESSION);
        const { getAuthSessionData } = await loadAuthUtils(route);

        expect(await getAuthSessionData()).toEqual(SESSION);
        expect(route.timeout).not.toHaveBeenCalled();
        expect(route.call).toHaveBeenCalledTimes(1);
    });

    it('G2 3000, the backend answers within it: the session, through .timeout(3000)', async () =>
    {
        vi.stubEnv('SPFN_AUTH_GUARD_TIMEOUT', '3000');
        const route = stubRoute(async () => SESSION);
        const { getAuthSessionData } = await loadAuthUtils(route);

        expect(await getAuthSessionData()).toEqual(SESSION);
        expect(route.timeout).toHaveBeenCalledExactlyOnceWith(3000);
        expect(route.call).toHaveBeenCalledTimes(1);
    });

    it('G3 50, the backend does not answer in 50 ms: the timeout is thrown, not read as signed out', async () =>
    {
        vi.stubEnv('SPFN_AUTH_GUARD_TIMEOUT', '50');
        vi.useFakeTimers();
        const backend = silentBackend();
        const { getAuthSessionData } = await loadAuthUtilsOver(backend.fetch);
        const { warn, error } = await spyMiddlewareLog();

        const lookup = getAuthSessionData();
        const settled = lookup.catch((thrown: unknown) => thrown);
        await backend.reached;
        await vi.advanceTimersByTimeAsync(50);

        expect(await settled).toMatchObject({ name: 'ApiError', errorType: 'timeout' });
        expect(error).toHaveBeenCalledExactlyOnceWith('Auth session lookup failed — not a sign-out, surfacing the error', expect.anything());
        expect(warn).not.toHaveBeenCalled();
    });

    it('G4 unset, the backend rejects with a network error: thrown with the error line, not read as signed out', async () =>
    {
        const { getAuthSessionData } = await loadAuthUtilsOver(async () =>
        {
            throw new TypeError('fetch failed');
        });
        const { warn, error } = await spyMiddlewareLog();

        await expect(getAuthSessionData()).rejects.toMatchObject({ name: 'ApiError', errorType: 'network' });
        expect(error).toHaveBeenCalledExactlyOnceWith('Auth session lookup failed — not a sign-out, surfacing the error', expect.objectContaining({
            error: expect.objectContaining({ name: 'ApiError', errorType: 'network' }),
        }));
        expect(warn).not.toHaveBeenCalled();
    });

    it('G5 3000, the backend answers the renewal-required refusal: RENEWAL_REQUIRED, as today', async () =>
    {
        vi.stubEnv('SPFN_AUTH_GUARD_TIMEOUT', '3000');
        const route = stubRoute(async () => Promise.reject(new SessionRenewalRequiredError()));
        const { getAuthSessionData, RENEWAL_REQUIRED } = await loadAuthUtils(route);

        expect(await getAuthSessionData()).toBe(RENEWAL_REQUIRED);
        expect(route.timeout).toHaveBeenCalledExactlyOnceWith(3000);
    });

    it('G8 a malformed value at runtime: the read throws out of the lookup, naming the variable', async () =>
    {
        vi.stubEnv('SPFN_AUTH_GUARD_TIMEOUT', 'abc');
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const route = stubRoute(async () => SESSION);
        const { getAuthSessionData } = await loadAuthUtils(route);

        await expect(getAuthSessionData()).rejects.toThrow();
        expect(route.call).not.toHaveBeenCalled();
        expect(consoleError.mock.calls.flat().join('\n')).toContain('SPFN_AUTH_GUARD_TIMEOUT');
    });
});

describe('the SPFN_AUTH_GUARD_TIMEOUT schema entry', () =>
{
    const validator = authEnvSchema.SPFN_AUTH_GUARD_TIMEOUT.validator;

    it.each(['0', '-1', 'abc', '2147483648'])('G6 refuses %s', (value) =>
    {
        expect(() => validator(value)).toThrow();
    });

    it('G6 accepts 3000, as a number, and has no default', () =>
    {
        expect(validator('3000')).toBe(3000);
        expect('default' in authEnvSchema.SPFN_AUTH_GUARD_TIMEOUT).toBe(false);
    });
});

describe('every guard reaches the backend through getAuthSessionData', () =>
{
    const helpers: Array<[string, (utils: typeof import('../../nextjs/guards/auth-utils')) => Promise<unknown>]> = [
        ['getAuthSessionData', utils => utils.getAuthSessionData()],
        ['getUserRole', utils => utils.getUserRole()],
        ['getUserPermissions', utils => utils.getUserPermissions()],
        ['hasAnyRole', utils => utils.hasAnyRole(['admin'])],
        ['hasAnyPermission', utils => utils.hasAnyPermission(['user:read'])],
    ];

    it.each(helpers)('G7 %s makes one lookup, bounded by .timeout(3000)', async (_name, run) =>
    {
        vi.stubEnv('SPFN_AUTH_GUARD_TIMEOUT', '3000');
        const route = stubRoute(async () => SESSION);

        await run(await loadAuthUtils(route));

        expect(route.timeout).toHaveBeenCalledExactlyOnceWith(3000);
        expect(route.call).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['RequireAuth', '../../nextjs/guards/require-auth', 'RequireAuth', {}],
        ['RequireRole', '../../nextjs/guards/require-role', 'RequireRole', { roles: 'admin' }],
        ['RequirePermission', '../../nextjs/guards/require-permission', 'RequirePermission', { permissions: 'user:read' }],
    ])('G7 %s makes one lookup, bounded by .timeout(3000)', async (_name, path, exported, props) =>
    {
        vi.stubEnv('SPFN_AUTH_GUARD_TIMEOUT', '3000');
        const route = stubRoute(async () => SESSION);
        stubGuardRuntime(route);

        const guard = (await import(path))[exported];
        await guard({ children: null, ...props });

        expect(route.timeout).toHaveBeenCalledExactlyOnceWith(3000);
        expect(route.call).toHaveBeenCalledTimes(1);
    });

    it('G7 no file under nextjs/guards names getAuthSession but auth-utils', () =>
    {
        const dir = join(__dirname, '../../nextjs/guards');
        const naming = readdirSync(dir).filter(file => readFileSync(join(dir, file), 'utf8').includes('getAuthSession.'));

        expect(naming).toEqual(['auth-utils.ts']);
    });
});

describe('a visitor with no readable session cookie (#548)', () =>
{
    it('N1 no session cookie: null, and the session route is not called', async () =>
    {
        seams.jar = new Map();
        const backend = vi.fn(async () => unauthorizedAnswer());
        const { getAuthSessionData } = await loadAuthUtilsOver(backend);

        expect(await getAuthSessionData()).toBeNull();
        expect(backend).not.toHaveBeenCalled();
    });

    it('N2 a session cookie sealed under another secret: null, and the session route is not called', async () =>
    {
        vi.stubEnv('SPFN_AUTH_SESSION_SECRET', 'another-secret-with-at-least-32-characters-for-testing');
        const route = stubRoute(async () => SESSION);
        const { getAuthSessionData } = await loadAuthUtils(route);

        expect(await getAuthSessionData()).toBeNull();
        expect(route.call).not.toHaveBeenCalled();
    });

    it('N3 hasAnyRole with no session cookie: false, and the session route is not called', async () =>
    {
        seams.jar = new Map();
        const route = stubRoute(async () => Promise.reject(Object.assign(new Error('missing'), { name: 'UnauthorizedError' })));
        const { hasAnyRole } = await loadAuthUtils(route);

        expect(await hasAnyRole(['admin'])).toBe(false);
        expect(route.call).not.toHaveBeenCalled();
    });

    it('N4 the README layout — getAuthSessionData, then <RequireAuth redirectTo="/login"> — with no cookie: redirected to /login', async () =>
    {
        seams.jar = new Map();
        const route = stubRoute(async () => Promise.reject(Object.assign(new Error('missing'), { name: 'UnauthorizedError' })));
        stubGuardRuntime(route);
        vi.doUnmock('../../nextjs/session-helpers');
        const { getAuthSessionData } = await import('../../nextjs/guards/auth-utils');
        const { RequireAuth } = await import('../../nextjs/guards/require-auth');

        const layout = async () =>
        {
            await getAuthSessionData();

            return RequireAuth({ children: null, redirectTo: '/login' });
        };

        await expect(layout()).rejects.toThrow('redirected to /login');
        expect(route.call).not.toHaveBeenCalled();
    });
});

interface StubRoute
{
    call: ReturnType<typeof vi.fn>;
    timeout: ReturnType<typeof vi.fn>;
}

/** A `getAuthSession` stand-in whose `.timeout()` hands back the same `call`. */
function stubRoute(answer: () => Promise<unknown>): StubRoute
{
    const call = vi.fn(answer);

    return { call, timeout: vi.fn(() => ({ call })) };
}

async function loadAuthUtils(route: StubRoute): Promise<typeof import('../../nextjs/guards/auth-utils')>
{
    vi.doMock('@spfn/auth', () => ({ authApi: { getAuthSession: route } }));

    return import('../../nextjs/guards/auth-utils');
}

/** auth-utils over the real client, whose every request goes to `fakeFetch`. */
async function loadAuthUtilsOver(fakeFetch: typeof fetch): Promise<typeof import('../../nextjs/guards/auth-utils')>
{
    vi.stubEnv('SPFN_APP_URL', 'http://app.test');
    vi.doMock('@spfn/auth', () => ({ authApi: createApi<any>({ fetch: fakeFetch }) }));

    return import('../../nextjs/guards/auth-utils');
}

/**
 * A backend that never answers; its request fails only when aborted. `reached`
 * settles once the client has sent it — after the client's timer is armed, so a
 * test advances the clock from there rather than before the call gets that far.
 */
function silentBackend(): { fetch: typeof fetch; reached: Promise<void> }
{
    let resolve: () => void = () => undefined;
    const reached = new Promise<void>(settle =>
    {
        resolve = settle;
    });

    const silentFetch = (_url: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    {
        resolve();

        return new Promise((_resolve, reject) =>
        {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });
    };

    return { fetch: silentFetch, reached };
}

async function spyMiddlewareLog()
{
    const { authLogger } = await import('../../server/logger');

    return {
        warn: vi.spyOn(authLogger.middleware, 'warn').mockImplementation(() => undefined),
        error: vi.spyOn(authLogger.middleware, 'error').mockImplementation(() => undefined),
    };
}

/** A browser that signed in: a session cookie sealed under the current secret. */
async function signedInJar(): Promise<Map<string, string>>
{
    const keyPair = generateKeyPair('ES256');
    const sealed = await sealSession({
        userId: '7',
        privateKey: keyPair.privateKey,
        keyId: keyPair.keyId,
        algorithm: keyPair.algorithm,
    } as SessionData, 3600);

    return new Map([[COOKIE_NAMES.SESSION, sealed]]);
}

/** What the backend answers a request that carries no credential. */
function unauthorizedAnswer(): Response
{
    return new Response(JSON.stringify({
        __type: 'UnauthorizedError',
        message: 'Authentication header missing or invalid: Bearer {token}',
        error: { code: 'UnauthorizedError' },
    }), { status: 401, headers: { 'content-type': 'application/json' } });
}

/** What a guard needs besides the lookup: a signed-in cookie, a JSX runtime, `redirect`. */
function stubGuardRuntime(route: StubRoute): void
{
    // `react` is not a dependency of this package; the guards render their
    // children through this stub, which is all a passing guard does here.
    const runtime = { jsx: () => null, jsxs: () => null, jsxDEV: () => null, Fragment: Symbol('Fragment') };

    vi.doMock('react/jsx-dev-runtime', () => runtime);
    vi.doMock('react/jsx-runtime', () => runtime);
    vi.doMock('next/navigation', () => ({
        redirect: (path: string) =>
        {
            throw new Error(`redirected to ${path}`);
        },
    }));
    vi.doMock('../../nextjs/session-helpers', () => ({ getSession: async () => ({ userId: '7' }) }));
    vi.doMock('@spfn/auth', () => ({ authApi: { getAuthSession: route } }));
}
