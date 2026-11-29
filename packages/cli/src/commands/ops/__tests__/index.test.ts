import { afterEach, describe, expect, it, vi } from 'vitest';

import type { OpsCommandDescriptor } from '../../../utils/ops/client.js';
import { destructiveConfirmationRequired, opsCommand } from '../index.js';

function command(effect?: OpsCommandDescriptor['effect']): OpsCommandDescriptor
{
    return {
        name: 'reconcile.key.forget',
        method: 'DELETE',
        path: '/_ops/reconcile/key/:key',
        ...(effect ? { effect } : {}),
        input: {},
    };
}

describe('destructiveConfirmationRequired', () =>
{
    it('requires --yes only for commands explicitly described as destructive', () =>
    {
        expect(destructiveConfirmationRequired(command('destructive'), undefined)).toBe(true);
        expect(destructiveConfirmationRequired(command('destructive'), true)).toBe(false);
        expect(destructiveConfirmationRequired(command('write'), undefined)).toBe(false);
        expect(destructiveConfirmationRequired(command(), undefined)).toBe(false);
    });

    it('requires --yes when the effect is unknown because its metadata was refused', () =>
    {
        // The alternative is reading a missing `effect` as harmless, which
        // opens the gate for precisely the commands the CLI could not verify.
        const refused = { ...command(), metadataRejected: true };

        expect(destructiveConfirmationRequired(refused, undefined)).toBe(true);
        expect(destructiveConfirmationRequired(refused, true)).toBe(false);
    });
});

describe('spfn ops list', () =>
{
    afterEach(() =>
    {
        vi.restoreAllMocks();
    });

    function answering(commands: unknown[]): void
    {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
            JSON.stringify({ manifestVersion: 1, commands }),
            { status: 200, headers: { 'content-type': 'application/json' } },
        ));
    }

    async function listed(...flags: string[]): Promise<string>
    {
        const printed = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        await opsCommand.parseAsync(
            ['list', '--app', 'https://api.example.com', '--token', 'spfn_ops_x', ...flags],
            { from: 'user' },
        );

        return printed.mock.calls.flat().join('\n');
    }

    it('21 — shows an app command\'s effect and summary on its line', async () =>
    {
        answering([{
            name: 'pageAdd', method: 'POST', path: '/_ops/pages', summary: 'Add a page', effect: 'write', input: {},
        }]);

        const output = await listed();

        expect(output).toMatch(/pageAdd.*POST \/_ops\/pages.*input: -  effect: write/);
        expect(output).toContain('    Add a page');
    });

    it('prints --json for a manifest without effects as it always has', async () =>
    {
        const command = { name: 'listSignups', method: 'GET', path: '/_ops/signups', input: {} };
        answering([command]);

        expect(await listed('--json')).toBe(JSON.stringify([command], null, 2));
    });
});

/**
 * A failure the CLI has words for is printed as them, exit 1 — not handed to
 * the binary's last resort, which prints the error object with its stack.
 */
describe('spfn ops — a failure in words', () =>
{
    /** `process.exit` is typed `never`, so the exit has to be caught as a throw. */
    class Exited extends Error
    {
        constructor(public readonly code: number | undefined)
        {
            super(`process.exit(${code})`);
        }
    }

    const APP = 'https://api.example.com';
    const MANIFEST = {
        manifestVersion: 1,
        commands: [{ name: 'forgetKey', method: 'DELETE', path: '/_ops/keys/:key', input: {} }],
    };

    afterEach(() =>
    {
        vi.restoreAllMocks();
    });

    function answer(status: number, body: string): Response
    {
        return new Response(body, { status, headers: { 'content-type': 'application/json' } });
    }

    /** What `fetch` rejects with when the request got no answer. */
    function unreachable(reason: string): TypeError
    {
        return new TypeError('fetch failed', { cause: new Error(reason) });
    }

    /** Run `spfn ops <argv>` against the app at `app`; a rejection other than the exit reaches the last resort. */
    async function ranAt(app: string, ...argv: string[]): Promise<{ code: number | undefined; output: string }>
    {
        const printed: unknown[] = [];
        const record = (...args: unknown[]) =>
        {
            printed.push(...args);
        };
        vi.spyOn(console, 'log').mockImplementation(record);
        vi.spyOn(console, 'error').mockImplementation(record);
        vi.spyOn(process, 'exit').mockImplementation(((code?: number) =>
        {
            throw new Exited(code);
        }) as never);
        // Commander keeps a parsed --param on the command for its next parse.
        opsCommand.commands.find(command => command.name() === 'call')?.setOptionValue('param', {});

        const exited = await opsCommand.parseAsync([...argv, '--app', app, '--token', 'spfn_ops_x'], { from: 'user' })
            .then(() => undefined, (error: unknown) => (error instanceof Exited ? error : Promise.reject(error)));

        return { code: exited?.code, output: printed.join('\n') };
    }

    async function ran(...argv: string[]): Promise<{ code: number | undefined; output: string }>
    {
        return await ranAt(APP, ...argv);
    }

    /** An answer whose body breaks off: what `text()` rejects with when the socket closes mid-answer. */
    function brokenOff(): Response
    {
        const closed = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });

        return { status: 200, text: async () => Promise.reject(new TypeError('terminated', { cause: closed })) } as Response;
    }

    function expectWords({ code, output }: { code: number | undefined; output: string }, line: string): void
    {
        expect(output).toContain(`❌ ${line}`);
        expect(output).not.toMatch(/^ {4}at /m);
        expect(code).toBe(1);
    }

    it.each([401, 403])('W1 — list, the manifest refused with %i: the token sentence', async (status) =>
    {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer(status, '{"error":"Invalid ops token"}'));

        expectWords(await ran('list'),
            'The app refused the ops token (check --token / SPFN_OPS_TOKEN / keychain).');
    });

    it('W2 — modules, no ops surface (404): the sentence naming createOpsRouter', async () =>
    {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer(404, '{"error":"Not Found"}'));

        expectWords(await ran('modules'), 'No ops surface at this app (GET /_ops/_manifest answered 404). '
            + 'Mount one with createOpsRouter() and .packages([opsRouter]).');
    });

    it.each([429, 503])('W3 — list, the manifest answered %i: the surface client\'s words', async (status) =>
    {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer(status, '{"error":"busy"}'));

        expectWords(await ran('list'), `Manifest request failed with status ${status}.`);
    });

    it('W4 — list, the app cannot be reached: the app URL and the cause\'s message, cleaned', async () =>
    {
        // A certificate's names are the server's text, and the cause quotes them.
        vi.spyOn(globalThis, 'fetch').mockRejectedValue(
            unreachable('Hostname/IP does not match certificate\'s altnames: DNS:\u001b[2Jevil.example'));

        expectWords(await ran('list'), `No answer from the app at ${APP} `
            + '(Hostname/IP does not match certificate\'s altnames: DNS:?[2Jevil.example).');
    });

    it.each([
        ['not JSON', answer(200, '<html>Bad gateway</html>')],
        ['not the shape', answer(200, '{"commands":"none"}')],
    ])('W5 — list, an answer that is %s: the surface client\'s words', async (_kind, response) =>
    {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);

        expectWords(await ran('list'), 'The manifest answer has an unknown shape.');
    });

    it('W6 — call, the invocation gets no answer: the app URL and the cause\'s message', async () =>
    {
        vi.spyOn(globalThis, 'fetch')
            .mockResolvedValueOnce(answer(200, JSON.stringify(MANIFEST)))
            .mockRejectedValueOnce(unreachable('read ECONNRESET'));

        expectWords(await ran('call', 'forgetKey', '--param', 'key=k1', '--yes'),
            `No answer from the app at ${APP} (read ECONNRESET).`);
    });

    it.each([
        ['missing', [], 'Missing path parameter "key" (pass --param key=<value>).'],
        ['empty', ['--param', 'key='], 'Path parameter "key" cannot be empty.'],
        ['a dot segment', ['--param', 'key=..'], 'Path parameter "key" contains dot segments and cannot be sent: "..".'],
    ])('W7 — call with a path parameter %s: the parameter\'s own refusal', async (_kind, flags, line) =>
    {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer(200, JSON.stringify(MANIFEST)));

        expectWords(await ran('call', 'forgetKey', ...flags, '--yes'), line);
    });

    it('W-T — a rejection fetch gives no network cause for still reaches the last resort', async () =>
    {
        // What fetch throws for a request it will not send — here a header —
        // is the request this CLI built: a bug, and its text can quote the token.
        const unsent = new TypeError('Headers.append: "Bearer spfn_ops_x" is an invalid header value.');
        vi.spyOn(globalThis, 'fetch').mockRejectedValue(unsent);

        await expect(ran('list')).rejects.toBe(unsent);
        expect(process.exit).not.toHaveBeenCalled();
    });

    it('A1 — --app with surrounding whitespace reaches the same request as without', async () =>
    {
        // An env file can supply the trailing space or `\r`; the path is joined onto the string.
        const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => answer(200, JSON.stringify(MANIFEST)));

        expect((await ranAt(` ${APP}/api \r`, 'list')).code).toBeUndefined();
        expect((await ranAt(`${APP}/api`, 'list')).code).toBeUndefined();

        expect(fetched.mock.calls.map(([url]) => url)).toEqual([`${APP}/api/_ops/_manifest`, `${APP}/api/_ops/_manifest`]);
    });

    it('P1 — localhost on two addresses, both refused: the line names a reason, not ()', async () =>
    {
        const both = Object.assign(new AggregateError([
            Object.assign(new Error('connect ECONNREFUSED ::1:8790'), { code: 'ECONNREFUSED' }),
            Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8790'), { code: 'ECONNREFUSED' }),
        ]), { code: 'ECONNREFUSED' });
        vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed', { cause: both }));

        expectWords(await ranAt('http://localhost:8790', 'list'), 'No answer from the app at http://localhost:8790 '
            + '(connect ECONNREFUSED ::1:8790; connect ECONNREFUSED 127.0.0.1:8790).');
    });

    it('P1b — a cause with neither a message nor errors: the line names its code', async () =>
    {
        const coded = Object.assign(new Error(''), { code: 'ECONN\u001bREFUSED' });
        vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed', { cause: coded }));

        expectWords(await ran('list'), `No answer from the app at ${APP} (ECONN?REFUSED).`);
    });

    it('P1c — reasons the errors repeat are named once, each cleaned', async () =>
    {
        const timedOut = () => Object.assign(new Error('connect ETIMEDOUT \u001b[2J'), { code: 'ETIMEDOUT' });
        const both = Object.assign(new AggregateError([timedOut(), timedOut()]), { code: 'ETIMEDOUT' });
        vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed', { cause: both }));

        expectWords(await ran('list'), `No answer from the app at ${APP} (connect ETIMEDOUT ?[2J).`);
    });

    it('P2 — a URL fetch could not parse is no failure of the network: it still reaches the last resort', async () =>
    {
        // Nothing was sent. Node's `Invalid URL` carries a code too; it is a TypeError, the class of a value refused.
        const invalid = Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL' });
        const unsent = new TypeError('Failed to parse URL from https://api.example.com /_ops/_manifest', { cause: invalid });
        vi.spyOn(globalThis, 'fetch').mockRejectedValue(unsent);

        await expect(ran('list')).rejects.toBe(unsent);
        expect(process.exit).not.toHaveBeenCalled();
    });

    it('P3 — a header undici refused to build is no failure of the network: it still reaches the last resort', async () =>
    {
        // Nothing was sent. undici's refusal is an InvalidArgumentError, not a TypeError, and its code says so.
        const refused = Object.assign(new Error('invalid Authorization header'), { name: 'InvalidArgumentError', code: 'UND_ERR_INVALID_ARG' });
        const unsent = new TypeError('fetch failed', { cause: refused });
        vi.spyOn(globalThis, 'fetch').mockRejectedValue(unsent);

        await expect(ran('list')).rejects.toBe(unsent);
        expect(process.exit).not.toHaveBeenCalled();
    });

    it('B1 — list, the manifest answer breaks off: the app URL and the reason', async () =>
    {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(brokenOff());

        expectWords(await ran('list'), `The answer from the app at ${APP} could not be read (other side closed).`);
    });

    it('B2 — call, the invocation\'s answer breaks off: the app URL and the reason', async () =>
    {
        vi.spyOn(globalThis, 'fetch')
            .mockResolvedValueOnce(answer(200, JSON.stringify(MANIFEST)))
            .mockResolvedValueOnce(brokenOff());

        expectWords(await ran('call', 'forgetKey', '--param', 'key=k1', '--yes'),
            `The answer from the app at ${APP} could not be read (other side closed).`);
    });

    it('B3 — list, an answer the app encoded wrongly: it could not be read, not that it broke off', async () =>
    {
        // What `text()` rejects with for `content-encoding: gzip` over a body that is not gzip.
        const undecodable = Object.assign(new Error('incorrect header check'), { code: 'Z_DATA_ERROR' });
        const encoded = { status: 200, text: async () => Promise.reject(new TypeError('terminated', { cause: undecodable })) } as Response;
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(encoded);

        expectWords(await ran('list'), `The answer from the app at ${APP} could not be read (incorrect header check).`);
    });

    it.each([
        ['no answer', () => Promise.reject(unreachable('connect ECONNREFUSED 127.0.0.1:8790')),
            'No answer from the app at http://localhost:8790/?[2Jx (connect ECONNREFUSED 127.0.0.1:8790).'],
        ['an answer broken off', async () => brokenOff(),
            'The answer from the app at http://localhost:8790/?[2Jx could not be read (other side closed).'],
    ])('C1 — %s: the app URL in the line is cleaned like the reason', async (_kind, fetched, line) =>
    {
        vi.spyOn(globalThis, 'fetch').mockImplementation(fetched);

        const result = await ranAt('http://localhost:8790/\u001b[2Jx', 'list');

        expectWords(result, line);
        expect(result.output).not.toContain('\u001b');
    });
});
