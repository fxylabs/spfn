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

// The poll loop sleeps with `node:timers/promises`, which fake timers do not
// reach; routed through the global `setTimeout`, a row's fake clock drives it.
vi.mock('node:timers/promises', async original => ({
    ...await original<object>(),
    setTimeout: (millis: number, value: unknown, options: { signal?: AbortSignal } = {}) =>
        new Promise((resolve, reject) =>
        {
            const timer = setTimeout(() => resolve(value), millis);

            options.signal?.addEventListener('abort', () =>
            {
                clearTimeout(timer);
                reject(new DOMException('aborted', 'AbortError'));
            }, { once: true });
        }),
}));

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
/** When each poll was sent, by the row's clock. */
let pollTimes: number[];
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
        if (route === 'POST /_auth/device/link/poll')
        {
            pollTimes.push(Date.now());
        }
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

/**
 * Run the command on a fake clock, a second at a time, until it ends. A loop
 * that never ends — a poll past the bound, asked again forever — fails here
 * rather than hanging the row.
 */
async function issueOnFakeClock(): Promise<void>
{
    let settled = false;
    const run = issue();
    const settle = () =>
    {
        settled = true;
    };

    run.then(settle, settle);

    for (let second = 0; !settled; second += 1)
    {
        if (second > 900)
        {
            throw new Error('the run was still going after 15 minutes of fake time');
        }

        await vi.advanceTimersByTimeAsync(1000);
    }

    await run;
}

const NOW = Date.UTC(2027, 1, 26, 5, 20);

/** Redeem's answer, on a row's fake clock: the code runs out `expiresIn` from now. */
const redeemed = (expiresIn = 600_000) => () => json({
    deviceCode: DEVICE_CODE, matchNumber: 73, expiresAtMillis: NOW + expiresIn,
    intervalMillis: 5000, reach: 'opsTokens', keyLifetimeMillis: LIFETIME,
});

const approvedNow = () => json({
    status: 'approved', mfaRequired: false, userId: '12', publicId: 'pub-12',
    passwordChangeRequired: false, keyReach: 'opsTokens', keyExpiresAtMillis: Date.now() + LIFETIME,
});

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
    pollTimes = [];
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
    vi.useRealTimers();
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
        expect(printed()).toContain('This app lets a terminal in from its own page. In your browser, open\n'
            + `   ${PAGE_URL}\n`
            + 'sign in, choose "Let a terminal in", and type the code it shows here.');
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
        { answer: 'a lifetime but no reach', echo: { reach: undefined, keyLifetimeMillis: LIFETIME } },
        { answer: 'a lifetime of 0', echo: { reach: 'opsTokens', keyLifetimeMillis: 0 } },
    ])('K5: redeem with $answer shows no number and never polls', async ({ echo }) =>
    {
        routes['POST /_auth/device/link/redeem'] = () => json({
            deviceCode: DEVICE_CODE, matchNumber: 73, expiresAtMillis: LINK_EXPIRES, intervalMillis: 5000, ...echo,
        });

        await expect(issue()).rejects.toThrow('process.exit');

        expect(exitCode).toBe(1);
        expect(trace).toEqual(['GET /_auth/device/link/terminal', 'POST /_auth/device/link/redeem', 'exit']);
        expect(printed()).not.toContain('type the number');
        expect(printed()).toContain('The app took the code without holding this terminal to ops tokens for at most '
            + '5 minutes, so this terminal shows no number and will not be let in. Press Refuse on the page.');
    });

    it.each([
        { answer: 'no intervalMillis', echo: { intervalMillis: undefined } },
        { answer: 'an intervalMillis of 0', echo: { intervalMillis: 0 } },
        { answer: 'a fractional intervalMillis', echo: { intervalMillis: 2500.5 } },
    ])('K24: redeem with $answer shows no number, never polls, and says the answer is unusable', async ({ echo }) =>
    {
        routes['POST /_auth/device/link/redeem'] = () => json({
            deviceCode: DEVICE_CODE, matchNumber: 73, expiresAtMillis: LINK_EXPIRES,
            reach: 'opsTokens', keyLifetimeMillis: LIFETIME, ...echo,
        });

        await expect(issue()).rejects.toThrow('process.exit');

        expect(exitCode).toBe(1);
        expect(trace).toEqual(['GET /_auth/device/link/terminal', 'POST /_auth/device/link/redeem', 'exit']);
        expect(printed()).not.toContain('type the number');
        expect(printed()).toContain('The app took the code, but its answer to it is something this CLI cannot use, '
            + 'so this terminal shows no number and will not be let in. Press Refuse on the page.');
        expect(printed()).not.toContain('without holding this terminal to ops tokens');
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

    it('K7: with --code the page is named, and the code is not asked for again', async () =>
    {
        await issue(['--code', 'WDJB-MJHT']);

        expect(printed()).toContain(PAGE_URL);
        expect(printed()).not.toContain('type the code');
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

    it('K8: Ctrl-C while waiting between polls exits at once, without waiting out the interval', async () =>
    {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
        routes['POST /_auth/device/link/redeem'] = redeemed();
        routes['POST /_auth/device/link/poll'] = () => json({ status: 'pending', intervalMillis: 5000 });

        const run = issue();
        while (vi.getTimerCount() === 0)
        {
            await vi.advanceTimersByTimeAsync(0);
        }
        process.emit('SIGINT');

        await expect(run).rejects.toThrow('process.exit');
        expect(exitCode).toBe(130);
        expect(Date.now()).toBe(NOW);
        expect(trace).toEqual([
            'GET /_auth/device/link/terminal',
            'POST /_auth/device/link/redeem',
            'POST /_auth/device/link/poll',
            'exit',
        ]);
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
        { setting: 'stdout that is not a terminal', env: { DISPLAY: ':0' }, extra: [], stdoutTTY: false },
    ])('K10: $setting announces the page and opens no browser', async ({ env, extra, stdoutTTY }) =>
    {
        Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
        Object.defineProperty(process.stdout, 'isTTY', { value: stdoutTTY ?? true, configurable: true });
        for (const [name, value] of Object.entries(env))
        {
            vi.stubEnv(name, value);
        }

        await issue(extra);

        expect(printed()).toContain(PAGE_URL);
        expect(spawn).not.toHaveBeenCalled();
    });

    it('K10: a local Linux desktop opens the page', async () =>
    {
        Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
        vi.stubEnv('DISPLAY', ':0');

        await issue();

        expect(spawn).toHaveBeenCalledWith('xdg-open', [PAGE_URL], expect.anything());
    });

    it('K10: with --code a local Linux desktop opens no second page', async () =>
    {
        Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
        vi.stubEnv('DISPLAY', ':0');

        await issue(['--code', 'WDJB-MJHT']);

        expect(printed()).toContain(PAGE_URL);
        expect(spawn).not.toHaveBeenCalled();
        expect(trace).toEqual(FULL_RUN);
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
            line: 'The code ran out, was cancelled on the page, or the page\'s session ended, before this terminal was let in.',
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

    it.each([
        { answer: 'no maximum lifetime', maxKeyLifetimeMillis: undefined },
        { answer: 'a maximum lifetime of 0', maxKeyLifetimeMillis: 0 },
    ])('K14: an offer with $answer stops before any code is read, and says what to check', async ({ maxKeyLifetimeMillis }) =>
    {
        routes['GET /_auth/device/link/terminal'] = () => json({
            offered: true, pageUrl: PAGE_URL, reach: 'opsTokens', maxKeyLifetimeMillis,
        });

        await expect(issue()).rejects.toThrow('process.exit');

        expect(exitCode).toBe(1);
        expect(trace).toEqual(['GET /_auth/device/link/terminal', 'exit']);
        expect(prompt).not.toHaveBeenCalled();
        expect(printed()).toContain('its terminal read is answering something this CLI cannot use. '
            + 'Whoever runs the app: check SPFN_AUTH_TERMINAL_LINK_PATH, and what sits in front of the app.');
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

    it('K15: a network error on one poll is asked again, after redeem\'s interval', async () =>
    {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
        routes['POST /_auth/device/link/redeem'] = redeemed();
        routes['POST /_auth/device/link/poll'] = () =>
        {
            if (pollTimes.length === 1)
            {
                throw new TypeError('fetch failed');
            }

            return approvedNow();
        };

        await issueOnFakeClock();

        expect(exitCode).toBeUndefined();
        expect(trace).toEqual([
            'GET /_auth/device/link/terminal',
            'POST /_auth/device/link/redeem',
            'POST /_auth/device/link/poll',
            'POST /_auth/device/link/poll',
            'POST /_auth/ops-tokens',
            'POST /_auth/logout',
        ]);
        expect(pollTimes[1] - pollTimes[0]).toBe(5000);
    });

    it.each([
        {
            answer: 'a 429 with Retry-After', wait: 7000,
            respond: () => new Response(JSON.stringify({ message: 'slow down' }), { status: 429, headers: { 'Retry-After': '7' } }),
        },
        {
            answer: 'a proxy\'s 502 that is not JSON', wait: 5000,
            respond: () => new Response('<html>Bad Gateway</html>', { status: 502 }),
        },
    ])('K15: $answer on a poll is asked again after $wait ms', async ({ respond, wait }) =>
    {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
        routes['POST /_auth/device/link/redeem'] = redeemed();
        routes['POST /_auth/device/link/poll'] = () => pollTimes.length === 1 ? respond() : approvedNow();

        await issueOnFakeClock();

        expect(exitCode).toBeUndefined();
        expect(trace.filter(route => route === 'POST /_auth/device/link/poll')).toHaveLength(2);
        expect(pollTimes[1] - pollTimes[0]).toBe(wait);
    });

    it('K15: polls that keep failing stop at the code\'s expiry, with its line, and none starts after it', async () =>
    {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
        routes['POST /_auth/device/link/redeem'] = redeemed(12_000);
        routes['POST /_auth/device/link/poll'] = () => json({ message: 'slow down' }, 429);

        await expect(issueOnFakeClock()).rejects.toThrow('process.exit');

        expect(exitCode).toBe(1);
        expect(pollTimes).toEqual([NOW, NOW + 5000, NOW + 10_000]);
        expect(trace.slice(-2)).toEqual(['POST /_auth/device/link/poll', 'exit']);
        expect(printed()).toContain('The code ran out, was cancelled on the page, or the page\'s session ended, before this terminal was let in.');
    });

    it.each([
        { signOut: 'signs the key out', respond: () => new Response(null, { status: 204 }) },
        { signOut: 'is told there was nothing to sign out (401)', respond: () => refusal(401, 'InvalidKeyError') },
    ])('K16: a link found spent after a lost answer $signOut, and says the terminal may have been let in', async ({ respond }) =>
    {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
        let logoutAuthorization: unknown;
        routes['POST /_auth/device/link/redeem'] = redeemed();
        routes['POST /_auth/device/link/poll'] = () =>
        {
            if (pollTimes.length === 1)
            {
                throw new TypeError('fetch failed');
            }

            return refusal(404, 'DeviceLinkNotFoundError');
        };
        routes['POST /_auth/logout'] = (_body, init) =>
        {
            logoutAuthorization = new Headers(init.headers).get('Authorization');

            return respond();
        };

        await expect(issueOnFakeClock()).rejects.toThrow('process.exit');

        expect(exitCode).toBe(1);
        expect(trace).toEqual([
            'GET /_auth/device/link/terminal',
            'POST /_auth/device/link/redeem',
            'POST /_auth/device/link/poll',
            'POST /_auth/device/link/poll',
            'POST /_auth/logout',
            'exit',
        ]);
        expect(logoutAuthorization).toBe(`Bearer ${SIGNED_TOKEN}`);
        expect(printed()).toContain('The connection dropped while the page\'s answer was on its way. '
            + 'If this terminal was let in, it has been signed out. Run the command again.');
        expect(printed()).not.toContain('Could not sign this terminal out');
    });

    it('K16: a 5xx is a lost answer — a link found spent after a 502 signs the key out and says so', async () =>
    {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
        routes['POST /_auth/device/link/redeem'] = redeemed();
        routes['POST /_auth/device/link/poll'] = () => pollTimes.length === 1
            ? new Response('<html>Bad Gateway</html>', { status: 502 })
            : refusal(404, 'DeviceLinkNotFoundError');

        await expect(issueOnFakeClock()).rejects.toThrow('process.exit');

        expect(exitCode).toBe(1);
        expect(trace.slice(-4)).toEqual([
            'POST /_auth/device/link/poll',
            'POST /_auth/device/link/poll',
            'POST /_auth/logout',
            'exit',
        ]);
        expect(printed()).toContain('The connection dropped while the page\'s answer was on its way. '
            + 'If this terminal was let in, it has been signed out. Run the command again.');
    });

    it('K16: a 404 on the first poll, with no answer lost before it, signs nothing out', async () =>
    {
        routes['POST /_auth/device/link/poll'] = () => refusal(404, 'DeviceLinkNotFoundError');

        await expect(issue()).rejects.toThrow('process.exit');

        expect(exitCode).toBe(1);
        expect(trace).toEqual([
            'GET /_auth/device/link/terminal',
            'POST /_auth/device/link/redeem',
            'POST /_auth/device/link/poll',
            'exit',
        ]);
    });

    it('K17: a refusal that is not JSON prints its status text cleaned', async () =>
    {
        const real = globalThis.fetch;
        vi.stubGlobal('fetch', async (input: URL | string, init: RequestInit = {}) =>
        {
            if (new URL(String(input)).pathname === '/_auth/device/link/redeem')
            {
                trace.push('POST /_auth/device/link/redeem');

                return { ok: false, status: 502, statusText: 'Bad\u001b[2J\u001b]0;pwned\u0007', text: async () => '<html>' };
            }

            return real(input, init);
        });

        await expect(issue()).rejects.toThrow('process.exit');

        expect(exitCode).toBe(1);
        expect(trace).toEqual(['GET /_auth/device/link/terminal', 'POST /_auth/device/link/redeem', 'exit']);
        expect(printed()).toContain('The app answered 502 Bad?[2J?]0;pwned? with something that is not JSON.');
        expect(printed()).not.toContain('\u001b');
    });

    it('K18: a pending answer with no interval waits redeem\'s before polling again', async () =>
    {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
        routes['POST /_auth/device/link/redeem'] = redeemed();
        routes['POST /_auth/device/link/poll'] = () => pollTimes.length === 1 ? json({ status: 'pending' }) : approvedNow();

        await issueOnFakeClock();

        expect(exitCode).toBeUndefined();
        expect(pollTimes[1] - pollTimes[0]).toBe(5000);
    });

    it('K19: a signal while check 3 signs the key out exits 130 once signed out', async () =>
    {
        const signingOut = deferred();
        let signedOut!: (response: Response) => void;
        routes['POST /_auth/device/link/poll'] = () => json({
            status: 'approved', mfaRequired: false, userId: '12', publicId: 'pub-12', passwordChangeRequired: false,
            keyExpiresAtMillis: LINK_EXPIRES + LIFETIME,
        });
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
        expect(trace).toEqual([
            'GET /_auth/device/link/terminal',
            'POST /_auth/device/link/redeem',
            'POST /_auth/device/link/poll',
            'POST /_auth/logout',
            'exit',
        ]);
    });

    it('K20: a page on plain http to another host is printed with why it is not opened, and the run goes on', async () =>
    {
        Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
        vi.stubEnv('DISPLAY', ':0');
        routes['GET /_auth/device/link/terminal'] = () => json({
            offered: true, pageUrl: 'http://app.example.com/t', reach: 'opsTokens', maxKeyLifetimeMillis: LIFETIME,
        });

        await issue();

        expect(exitCode).toBeUndefined();
        expect(trace).toEqual(FULL_RUN);
        expect(printed()).toContain('http://app.example.com/t');
        expect(printed()).toContain('This page is plain http to another machine, so it is not opened here: '
            + 'the CLI refuses such an address for --app.');
        expect(spawn).not.toHaveBeenCalled();
    });

    it.each([
        { moment: 'while it waits to poll again', polls: 1 },
        { moment: 'during the next poll', polls: 2 },
    ])('K21: Ctrl-C $moment after a lost answer, nothing heard since, signs the key out and says so, exit 130', async ({ polls }) =>
    {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
        let logoutAuthorization: unknown;
        routes['POST /_auth/device/link/redeem'] = redeemed();
        routes['POST /_auth/device/link/poll'] = (body, init) =>
        {
            if (pollTimes.length === 1)
            {
                throw new TypeError('fetch failed');
            }

            return heldUntilAborted(() => undefined)(body, init);
        };
        routes['POST /_auth/logout'] = (_body, init) =>
        {
            logoutAuthorization = new Headers(init.headers).get('Authorization');

            return refusal(401, 'InvalidKeyError');
        };

        const run = issue();
        while (pollTimes.length < polls || (polls === 1 && vi.getTimerCount() === 0))
        {
            await vi.advanceTimersByTimeAsync(1000);
        }
        process.emit('SIGINT');

        await expect(run).rejects.toThrow('process.exit');
        expect(exitCode).toBe(130);
        expect(trace).toEqual([
            'GET /_auth/device/link/terminal',
            'POST /_auth/device/link/redeem',
            ...Array(polls).fill('POST /_auth/device/link/poll'),
            'POST /_auth/logout',
            'exit',
        ]);
        expect(logoutAuthorization).toBe(`Bearer ${SIGNED_TOKEN}`);
        expect(printed()).toContain('The connection dropped while the page\'s answer was on its way. '
            + 'If this terminal was let in, it has been signed out. Run the command again.');
        expect(printed()).not.toContain('Nothing was let in');
    });

    it('K21: a lost answer, then every poll failing until the code\'s expiry, signs the key out and says so, exit 1', async () =>
    {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
        routes['POST /_auth/device/link/redeem'] = redeemed(12_000);
        routes['POST /_auth/device/link/poll'] = () =>
        {
            if (pollTimes.length === 1)
            {
                throw new TypeError('fetch failed');
            }

            return json({ message: 'slow down' }, 429);
        };

        await expect(issueOnFakeClock()).rejects.toThrow('process.exit');

        expect(exitCode).toBe(1);
        expect(pollTimes).toEqual([NOW, NOW + 5000, NOW + 10_000]);
        expect(trace.slice(-3)).toEqual(['POST /_auth/device/link/poll', 'POST /_auth/logout', 'exit']);
        expect(printed()).toContain('The connection dropped while the page\'s answer was on its way. '
            + 'If this terminal was let in, it has been signed out. Run the command again.');
        expect(printed()).not.toContain('The code ran out');
    });

    it('K22: a pending answer after a lost one settles it — Ctrl-C then signs nothing out, exit 130', async () =>
    {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
        routes['POST /_auth/device/link/redeem'] = redeemed();
        routes['POST /_auth/device/link/poll'] = () =>
        {
            if (pollTimes.length === 1)
            {
                throw new TypeError('fetch failed');
            }

            return json({ status: 'pending', intervalMillis: 5000 });
        };

        const run = issue();
        while (pollTimes.length < 2 || vi.getTimerCount() === 0)
        {
            await vi.advanceTimersByTimeAsync(1000);
        }
        process.emit('SIGINT');

        await expect(run).rejects.toThrow('process.exit');
        expect(exitCode).toBe(130);
        expect(trace).toEqual([
            'GET /_auth/device/link/terminal',
            'POST /_auth/device/link/redeem',
            'POST /_auth/device/link/poll',
            'POST /_auth/device/link/poll',
            'exit',
        ]);
        expect(printed()).toContain('Stopped. Nothing was let in. The page still shows this terminal; press Refuse there.');
    });
    const NOT_JSON_404 = () => new Response('<html>default backend - 404</html>', { status: 404 });
    const WAF_403 = () => json({ message: 'blocked' }, 403);
    const LOST_ANSWER_LINE = 'The connection dropped while the page\'s answer was on its way. '
        + 'If this terminal was let in, it has been signed out. Run the command again.';

    it.each([
        { answer: 'a proxy\'s non-JSON 404', respond: NOT_JSON_404, line: 'The app answered 404  with something that is not JSON.' },
        { answer: 'a JSON 403 from a WAF', respond: WAF_403, line: 'blocked' },
    ])('K23: a lost answer, then $answer, signs the key out and says both things, exit 1', async ({ respond, line }) =>
    {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
        routes['POST /_auth/device/link/redeem'] = redeemed();
        routes['POST /_auth/device/link/poll'] = () =>
        {
            if (pollTimes.length === 1)
            {
                throw new TypeError('fetch failed');
            }

            return respond();
        };

        await expect(issueOnFakeClock()).rejects.toThrow('process.exit');

        expect(exitCode).toBe(1);
        expect(trace.slice(-3)).toEqual(['POST /_auth/device/link/poll', 'POST /_auth/logout', 'exit']);
        expect(printed()).toContain(line);
        expect(printed()).toContain(LOST_ANSWER_LINE);
    });

    it.each([
        { answer: 'a proxy\'s non-JSON 404', respond: NOT_JSON_404, line: 'The app answered 404  with something that is not JSON.' },
        { answer: 'a JSON 403 from a WAF', respond: WAF_403, line: 'blocked' },
    ])('K23: $answer on the first poll, with no answer lost before it, signs nothing out', async ({ respond, line }) =>
    {
        routes['POST /_auth/device/link/poll'] = respond;

        await expect(issue()).rejects.toThrow('process.exit');

        expect(exitCode).toBe(1);
        expect(trace).toEqual([
            'GET /_auth/device/link/terminal',
            'POST /_auth/device/link/redeem',
            'POST /_auth/device/link/poll',
            'exit',
        ]);
        expect(printed()).toContain(line);
        expect(printed()).not.toContain('The connection dropped');
    });

    it('K23: a lost answer, then a refusal the server names, signs nothing out — nothing was let in', async () =>
    {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
        routes['POST /_auth/device/link/redeem'] = redeemed();
        routes['POST /_auth/device/link/poll'] = () =>
        {
            if (pollTimes.length === 1)
            {
                throw new TypeError('fetch failed');
            }

            return refusal(403, 'DeviceLinkDeniedError');
        };

        await expect(issueOnFakeClock()).rejects.toThrow('process.exit');

        expect(exitCode).toBe(1);
        expect(trace.slice(-2)).toEqual(['POST /_auth/device/link/poll', 'exit']);
        expect(trace).not.toContain('POST /_auth/logout');
        expect(printed()).toContain('Refused on the page. Nothing was let in.');
        expect(printed()).not.toContain('The connection dropped');
    });
});
