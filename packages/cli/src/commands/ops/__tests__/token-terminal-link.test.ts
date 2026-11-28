/**
 * `spfn ops token` — a terminal let in through the app's own page (#524).
 *
 * A password sign-in cannot complete a second step, so an app that declares a
 * terminal page lets the terminal in by device link: the page shows a code, the
 * CLI redeems it with a fresh key and shows a number, the operator types the
 * number on the page. The server narrows the key it registers — ops tokens
 * only, for at most the step-up window — but only a server that knows how
 * does, and the CLI is what refuses to end up holding a full key from one that
 * does not. Every row here is a way that would go unnoticed: the run still
 * prints a token, or still exits, while it held more than the page offered,
 * printed what it must not, or left a key behind.
 *
 * The rows enter at the command and stub only the application (`fetch`), the
 * prompt, the key pair and `spawn`, so what they pin is the sequence of calls
 * the operator's run makes. `exit` is recorded into the same trace: a stubbed
 * exit lets execution continue, so only the order tells "stopped" from "went
 * on".
 */

import { format } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const prompt = vi.hoisted(() => vi.fn());
const spawn = vi.hoisted(() => vi.fn(() => ({ on: () => ({ unref: () => undefined }) })));

vi.mock('prompts', () => ({ default: prompt }));
vi.mock('node:child_process', async original => ({ ...await original<object>(), spawn }));

vi.mock('../../../utils/ops/auth-crypto.js', () => ({
    loadAuthCrypto: async () => ({
        generateKeyPair: () => ({
            publicKey: 'public',
            privateKey: PRIVATE_KEY,
            keyId: 'ephemeral-key',
            fingerprint: 'fingerprint',
            algorithm: 'ES256',
        }),
        generateClientToken: () => SIGNED_TOKEN,
    }),
}));

import { buildTokenCommand } from '../token.js';

const PRIVATE_KEY = 'PRIVATE-KEY-MATERIAL';
const SIGNED_TOKEN = 'SIGNED-REQUEST-TOKEN';
const DEVICE_CODE = 'DEVICE-CODE-SECRET';
const EMAIL = 'admin@secret.example';
const PAGE_URL = 'https://app.example.com/admin/terminal';
const LIFETIME = 300_000;
const LINK_EXPIRES = Date.UTC(2027, 1, 26, 5, 32);
const PLATFORM = process.platform;

type Handler = (body: any, init: RequestInit) => Response | Promise<Response>;

/** Every request the run made, and its exit, in order. */
let trace: string[];
let exitCode: number | undefined;
let routes: Record<string, Handler>;
let redeemBody: any;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const refusal = (status: number, type: string, extra: Record<string, unknown> = {}) =>
    json({ __type: type, message: `${type} from the app`, ...extra }, status);

/** The app as it answers when every part of the door is there. */
function defaultRoutes(): Record<string, Handler>
{
    return {
        'GET /_auth/device/link/terminal': () => json({
            offered: true, pageUrl: PAGE_URL, reach: 'opsTokens', maxKeyLifetimeMillis: LIFETIME,
        }),
        'POST /_auth/device/link/redeem': () => json({
            deviceCode: DEVICE_CODE, matchNumber: 73, expiresAtMillis: LINK_EXPIRES,
            intervalMillis: 5000, reach: 'opsTokens', keyLifetimeMillis: LIFETIME,
        }),
        'POST /_auth/device/link/poll': () => json({
            status: 'approved', mfaRequired: false, userId: '12', publicId: 'pub-12', email: EMAIL,
            passwordChangeRequired: false, keyReach: 'opsTokens', keyExpiresAtMillis: LINK_EXPIRES + LIFETIME,
        }),
        'POST /_auth/ops-tokens': () => json({
            token: 'spfn_ops_issued',
            opsToken: { id: 7, name: 'deploy', scopes: ['waitlist:read'], expiresAt: null, revokedAt: null, lastUsedAt: null },
        }),
        'POST /_auth/logout': () => new Response(null, { status: 204 }),
        'POST /_auth/login': () => json({ mfaRequired: true }, 202),
    };
}

function serve(): void
{
    vi.stubGlobal('fetch', async (input: URL | string, init: RequestInit = {}) =>
    {
        const route = `${init.method ?? 'GET'} ${new URL(String(input)).pathname}`;
        const body = init.body ? JSON.parse(String(init.body)) : undefined;

        trace.push(route);
        if (route === 'POST /_auth/device/link/redeem')
        {
            redeemBody = body;
        }

        return routes[route]?.(body, init) ?? json({ message: 'Not found' }, 404);
    });
}

/** A request held open until the run aborts it, as a long poll is. */
function heldUntilAborted(reached: () => void): Handler
{
    return (_body, init) => new Promise<Response>((_resolve, reject) =>
    {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        reached();
    });
}

function deferred(): { promise: Promise<void>; resolve: () => void }
{
    let resolve!: () => void;
    const promise = new Promise<void>(r => resolve = r);

    return { promise, resolve };
}

async function issue(extra: string[] = []): Promise<void>
{
    await buildTokenCommand().parseAsync(
        ['issue', '--name', 'deploy', '--scopes', 'waitlist:read', '--app', 'http://localhost:8790', ...extra],
        { from: 'user' },
    );
}

/**
 * Everything the run wrote, through console and straight to the streams. A
 * console call is rendered as Node renders it, so an object printed whole
 * shows its fields rather than `[object Object]`.
 */
function printed(): string
{
    return [
        ...vi.mocked(console.log).mock.calls.map(call => format(...call)),
        ...vi.mocked(console.error).mock.calls.map(call => format(...call)),
        ...vi.mocked(process.stdout.write).mock.calls.map(call => String(call[0])),
        ...vi.mocked(process.stderr.write).mock.calls.map(call => String(call[0])),
    ].join('\n');
}

/** The operator's clock, as the CLI prints a time. */
function clockOf(millis: number): string
{
    const at = new Date(millis);

    return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}

const FULL_RUN = [
    'GET /_auth/device/link/terminal',
    'POST /_auth/device/link/redeem',
    'POST /_auth/device/link/poll',
    'POST /_auth/ops-tokens',
    'POST /_auth/logout',
];

beforeEach(() =>
{
    trace = [];
    exitCode = undefined;
    redeemBody = undefined;
    routes = defaultRoutes();
    serve();
    prompt.mockReset();
    prompt.mockResolvedValue({ code: 'WDJB-MJHT' });
    spawn.mockClear();
    vi.stubEnv('SSH_CONNECTION', '');
    vi.stubEnv('SSH_CLIENT', '');
    vi.stubEnv('SSH_TTY', '');
    vi.stubEnv('DISPLAY', '');
    vi.stubEnv('WAYLAND_DISPLAY', '');
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    vi.spyOn(console, 'log').mockImplementation(() =>
    {});
    vi.spyOn(console, 'error').mockImplementation(() =>
    {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) =>
    {
        exitCode = code;
        trace.push('exit');

        throw new Error('process.exit');
    }) as never);
});

afterEach(() =>
{
    Object.defineProperty(process, 'platform', { value: PLATFORM, configurable: true });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

describe('spfn ops token issue, through the app\'s terminal page', () =>
{
    it('K3: an offered page is the way in — the password is never asked for', async () =>
    {
        await issue();

        expect(trace).toEqual(FULL_RUN);
        expect(exitCode).toBeUndefined();
        expect(prompt.mock.calls.flat().flat().map(question => question.type)).not.toContain('password');
        expect(printed()).toContain('type the number 73');
        expect(printed()).toContain('ops tokens as you, for 5 minutes');
        expect(printed()).toContain('Signed this terminal out.');
    });

    it.each([
        { answer: 'a 404 (an older server)', respond: () => json({ message: 'Not found' }, 404) },
        { answer: '404 CHANNEL_DISABLED', respond: () => refusal(404, 'ChannelDisabledError', { code: 'CHANNEL_DISABLED' }) },
        { answer: 'offered: false', respond: () => json({ offered: false }) },
        { answer: 'a 200 that is not JSON', respond: () => new Response('<html></html>', { status: 200 }) },
    ])('K4: $answer leaves the password, and redeems nothing', async ({ respond }) =>
    {
        routes['GET /_auth/device/link/terminal'] = respond;
        prompt.mockResolvedValue({ email: 'admin@test.com', password: 'a password' });

        await expect(issue()).rejects.toThrow('process.exit');

        expect(trace).toEqual(['GET /_auth/device/link/terminal', 'POST /_auth/login', 'exit']);
    });

    it('K4: --code where no page is offered is refused unused', async () =>
    {
        routes['GET /_auth/device/link/terminal'] = () => json({ offered: false });

        await expect(issue(['--code', 'WDJB-MJHT'])).rejects.toThrow('process.exit');

        expect(exitCode).toBe(1);
        expect(trace).toEqual(['GET /_auth/device/link/terminal', 'exit']);
        expect(printed()).toContain('does not offer a terminal page, so the code was not used');
    });

    it.each([
        { answer: 'no reach (an older server)', echo: { reach: undefined, keyLifetimeMillis: undefined } },
        { answer: 'a lifetime above the page\'s maximum', echo: { reach: 'opsTokens', keyLifetimeMillis: LIFETIME + 1 } },
    ])('K5: redeem with $answer shows no number and never polls', async ({ echo }) =>
    {
        routes['POST /_auth/device/link/redeem'] = () => json({
            deviceCode: DEVICE_CODE, matchNumber: 73, expiresAtMillis: LINK_EXPIRES, intervalMillis: 5000, ...echo,
        });

        await expect(issue()).rejects.toThrow('process.exit');

        expect(exitCode).toBe(1);
        expect(trace).toEqual(['GET /_auth/device/link/terminal', 'POST /_auth/device/link/redeem', 'exit']);
        expect(printed()).not.toContain('type the number');
    });

    it.each([
        { answer: 'no keyReach (an older instance)', approved: { keyReach: undefined } },
        { answer: 'a key expiry past redeem\'s bound', approved: { keyExpiresAtMillis: LINK_EXPIRES + LIFETIME + 1 } },
    ])('K6: an approved poll with $answer is signed out at once', async ({ approved }) =>
    {
        routes['POST /_auth/device/link/poll'] = () => json({
            status: 'approved', mfaRequired: false, userId: '12', publicId: 'pub-12', passwordChangeRequired: false,
            keyReach: 'opsTokens', keyExpiresAtMillis: LINK_EXPIRES + LIFETIME, ...approved,
        });

        await expect(issue()).rejects.toThrow('process.exit');

        expect(exitCode).toBe(1);
        expect(trace).toEqual([
            'GET /_auth/device/link/terminal',
            'POST /_auth/device/link/redeem',
            'POST /_auth/device/link/poll',
            'POST /_auth/logout',
            'exit',
        ]);
    });

    it('K7: no terminal and no --code stops before redeem, naming the page cleaned', async () =>
    {
        Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
        routes['GET /_auth/device/link/terminal'] = () => json({
            offered: true, pageUrl: 'https://app.example.com/admin/\u001b[2Jterminal',
            reach: 'opsTokens', maxKeyLifetimeMillis: LIFETIME,
        });

        await expect(issue()).rejects.toThrow('process.exit');

        expect(exitCode).toBe(1);
        expect(trace).toEqual(['GET /_auth/device/link/terminal', 'exit']);
        expect(printed()).toContain('reads the code shown on https://app.example.com/admin/');
        expect(printed()).not.toContain('\u001b');
        expect(prompt).not.toHaveBeenCalled();
    });

    it('K7: --code on a run with no terminal is what redeem receives', async () =>
    {
        Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });

        await issue(['--code', 'X']);

        expect(redeemBody.userCode).toBe('X');
        expect(prompt).not.toHaveBeenCalled();
        expect(trace).toEqual(FULL_RUN);
    });

    it('K8: Ctrl-C after redeem, before collection, polls no more and signs nothing out', async () =>
    {
        const polling = deferred();
        routes['POST /_auth/device/link/poll'] = heldUntilAborted(polling.resolve);

        const run = issue();
        await polling.promise;
        process.emit('SIGINT');

        await expect(run).rejects.toThrow('process.exit');
        expect(exitCode).toBe(130);
        expect(trace).toEqual([
            'GET /_auth/device/link/terminal',
            'POST /_auth/device/link/redeem',
            'POST /_auth/device/link/poll',
            'exit',
        ]);
        expect(printed()).toContain('press Refuse there');
    });

    it('K8: Ctrl-C after collection signs the key out, then exits 130', async () =>
    {
        const issuing = deferred();
        routes['POST /_auth/ops-tokens'] = heldUntilAborted(issuing.resolve);

        const run = issue();
        await issuing.promise;
        process.emit('SIGINT');

        await expect(run).rejects.toThrow('process.exit');
        expect(exitCode).toBe(130);
        expect(trace).toEqual([...FULL_RUN, 'exit']);
    });

    it('K8: a second Ctrl-C exits at once, whatever is pending', async () =>
    {
        const issuing = deferred();
        const signingOut = deferred();
        let signedOut!: (response: Response) => void;
        routes['POST /_auth/ops-tokens'] = heldUntilAborted(issuing.resolve);
        routes['POST /_auth/logout'] = () => new Promise<Response>((resolve) =>
        {
            signedOut = resolve;
            signingOut.resolve();
        });

        const run = issue();
        await issuing.promise;
        process.emit('SIGINT');
        await signingOut.promise;

        expect(() => process.emit('SIGINT')).toThrow('process.exit');
        expect(exitCode).toBe(130);
        expect(trace).toEqual([...FULL_RUN, 'exit']);

        // A real exit ends the run here; the stub does not, so the run is
        // finished for the rows after this one.
        signedOut(new Response(null, { status: 204 }));
        await expect(run).rejects.toThrow('process.exit');
    });

    it('K8: Ctrl-C at the code prompt exits 130 before anything is redeemed', async () =>
    {
        prompt.mockImplementation(async (_question, options) =>
        {
            options.onCancel();

            return {};
        });

        await expect(issue()).rejects.toThrow('process.exit');

        expect(exitCode).toBe(130);
        expect(trace).toEqual(['GET /_auth/device/link/terminal', 'exit']);
    });

    it('K8: a signal while the code is being typed exits 130 at once', async () =>
    {
        const asking = deferred();
        let answered!: (answer: object) => void;
        prompt.mockImplementation(() => new Promise((resolve) =>
        {
            answered = resolve;
            asking.resolve();
        }));

        const run = issue();
        await asking.promise;

        expect(() => process.emit('SIGTERM')).toThrow('process.exit');
        expect(exitCode).toBe(130);
        expect(trace).toEqual(['GET /_auth/device/link/terminal', 'exit']);

        // A real exit ends the run here; the stub does not, so the run is
        // finished for the rows after this one.
        routes['POST /_auth/device/link/redeem'] = () => refusal(404, 'DeviceLinkNotFoundError');
        answered({ code: 'WDJB-MJHT' });
        await expect(run).rejects.toThrow('process.exit');
    });

    it('K8: Ctrl-C while signing out after the call exits 130 once signed out', async () =>
    {
        const signingOut = deferred();
        let signedOut!: (response: Response) => void;
        routes['POST /_auth/logout'] = () => new Promise<Response>((resolve) =>
        {
            signedOut = resolve;
            signingOut.resolve();
        });

        const run = issue();
        await signingOut.promise;
        process.emit('SIGINT');
        signedOut(new Response(null, { status: 204 }));

        await expect(run).rejects.toThrow('process.exit');
        expect(exitCode).toBe(130);
        expect(trace).toEqual([...FULL_RUN, 'exit']);
    });

    it('K9: the device code, the key, the signed token and the email are never printed', async () =>
    {
        await issue();

        expect(trace).toEqual(FULL_RUN);
        for (const secret of [DEVICE_CODE, PRIVATE_KEY, SIGNED_TOKEN, EMAIL])
        {
            expect(printed()).not.toContain(secret);
        }
    });

    it.each([
        { setting: 'Linux without a display', env: {}, extra: [] },
        { setting: 'an SSH session', env: { DISPLAY: ':0', SSH_CONNECTION: '10.0.0.1 22 10.0.0.2 22' }, extra: [] },
        { setting: '--no-browser', env: { DISPLAY: ':0' }, extra: ['--no-browser'] },
        { setting: 'a page on plain http to another host', env: { DISPLAY: ':0' }, extra: [], pageUrl: 'http://app.example.com/t' },
    ])('K10: $setting announces the page and opens no browser', async ({ env, extra, pageUrl }) =>
    {
        Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
        for (const [name, value] of Object.entries(env))
        {
            vi.stubEnv(name, value);
        }
        routes['GET /_auth/device/link/terminal'] = () => json({
            offered: true, pageUrl: pageUrl ?? PAGE_URL, reach: 'opsTokens', maxKeyLifetimeMillis: LIFETIME,
        });

        await issue(extra);

        expect(printed()).toContain(pageUrl ?? PAGE_URL);
        expect(spawn).not.toHaveBeenCalled();
    });

    it('K10: a local Linux desktop opens the page', async () =>
    {
        Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
        vi.stubEnv('DISPLAY', ':0');

        await issue();

        expect(spawn).toHaveBeenCalledWith('xdg-open', [PAGE_URL], expect.anything());
    });

    it.each([
        {
            outcome: 'a wrong number', route: 'POST /_auth/device/link/poll',
            respond: () => refusal(400, 'DeviceLinkWrongMatchError'),
            line: 'The number typed on the page was not this terminal\'s. Nothing was let in.',
        },
        {
            outcome: 'a refusal', route: 'POST /_auth/device/link/poll',
            respond: () => refusal(403, 'DeviceLinkDeniedError'),
            line: 'Refused on the page. Nothing was let in.',
        },
        {
            outcome: 'an expiry', route: 'POST /_auth/device/link/poll',
            respond: () => refusal(400, 'DeviceLinkExpiredError'),
            line: 'The code ran out, or the page\'s session ended, before this terminal was let in.',
        },
        {
            outcome: 'a sign-in the app refuses', route: 'POST /_auth/device/link/poll',
            respond: () => refusal(403, 'SignInRefusedError', { details: { code: 'locked\u001b[2J' } }),
            line: 'The app refused this terminal\'s sign-in (locked?[2J).',
        },
        {
            outcome: 'redeem 404', route: 'POST /_auth/device/link/redeem',
            respond: () => refusal(404, 'DeviceLinkNotFoundError'),
            line: 'The app did not accept that code: mistyped, run out, or used by another device first.',
        },
        {
            outcome: 'STEP_UP_REQUIRED at issuance', route: 'POST /_auth/ops-tokens', signedIn: true,
            respond: () => refusal(403, 'StepUpRequiredError', { code: 'STEP_UP_REQUIRED' }),
            line: 'The second factor proved in the browser ran out before this terminal could use it. Nothing was issued.',
        },
        {
            outcome: 'PASSKEY_PROOF_REQUIRED at issuance', route: 'POST /_auth/ops-tokens', signedIn: true,
            respond: () => refusal(403, 'PasskeyProofRequiredError', { code: 'PASSKEY_PROOF_REQUIRED' }),
            line: 'This account has session binding on: an ops token is issued only from a browser that holds your passkey.',
        },
    ])('K11: $outcome has its own line and exits 1', async ({ route, respond, line, signedIn }) =>
    {
        routes[route] = respond;

        await expect(issue()).rejects.toThrow('process.exit');

        expect(exitCode).toBe(1);
        expect(printed()).toContain(line);
        expect(printed()).not.toContain('\u001b');
        expect(trace.slice(-2)).toEqual([signedIn ? 'POST /_auth/logout' : route, 'exit']);
    });

    it('K13: the user id and the number the app sends are printed cleaned', async () =>
    {
        routes['POST /_auth/device/link/redeem'] = () => json({
            deviceCode: DEVICE_CODE, matchNumber: '73\u001b[2J', expiresAtMillis: LINK_EXPIRES,
            intervalMillis: 5000, reach: 'opsTokens', keyLifetimeMillis: LIFETIME,
        });
        routes['POST /_auth/device/link/poll'] = () => json({
            status: 'approved', mfaRequired: false, userId: '12\u001b]0;title\u0007', publicId: 'pub-12',
            passwordChangeRequired: false, keyReach: 'opsTokens', keyExpiresAtMillis: LINK_EXPIRES + LIFETIME,
        });

        await issue();

        expect(printed()).toContain('type the number 73?[2J');
        expect(printed()).toContain('Let in (user 12?]0;title?)');
        expect(printed()).not.toContain('\u001b');
    });

    it('K14: an offer that names no usable maximum lifetime stops before any code is read', async () =>
    {
        routes['GET /_auth/device/link/terminal'] = () => json({ offered: true, pageUrl: PAGE_URL, reach: 'opsTokens' });

        await expect(issue()).rejects.toThrow('process.exit');

        expect(exitCode).toBe(1);
        expect(trace).toEqual(['GET /_auth/device/link/terminal', 'exit']);
        expect(prompt).not.toHaveBeenCalled();
    });

    it('K12: a failed sign-out names when the key stops working by itself, and the run still succeeds', async () =>
    {
        routes['POST /_auth/logout'] = () => json({ message: 'down\u001b]0;title\u0007' }, 503);

        await issue();

        expect(exitCode).toBeUndefined();
        expect(printed()).toContain(
            `Could not sign this terminal out (down?]0;title?). Its key stops working at ${clockOf(LINK_EXPIRES + LIFETIME)} by itself.`,
        );
    });
});
