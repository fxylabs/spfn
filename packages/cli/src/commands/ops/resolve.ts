/**
 * Shared resolution for `spfn ops` subcommands: which app to talk to and
 * which token to present. The token value is resolved, used, and never
 * printed.
 */

import chalk from 'chalk';
import { transportRefusalOf, withoutUserinfo } from '../../surface/transport.js';
import { keychainSupported, loadOpsToken } from '../../utils/ops/keychain.js';

export interface OpsTargetOptions
{
    app?: string;
    token?: string;
}

/** An ops token, and where it came from — the only thing said about it. */
interface FoundToken
{
    value: string;
    from: string;
}

/**
 * What the client will not put in an HTTP header value: any character but a
 * tab, printable ASCII and U+0080–U+00FF. `Headers` refuses fewer (NUL, CR, LF,
 * past U+00FF); Node's undici checks again as it builds the request and
 * refuses the rest of the control characters and DEL — the set here is the
 * stricter of the two, the one a request is actually built under.
 */
const UNCARRIABLE = /[^\t\x20-\x7e\x80-\xff]/;

/**
 * Refuse an app URL that would carry a secret in the clear.
 *
 * Every `spfn ops` command sends one: `token issue` prompts for an
 * administrator's password and posts it, and `list` / `call` present an ops
 * token. A stale `SPFN_OPS_APP` left over from a local run, or a typo'd
 * `--app`, is enough to put either on the wire unencrypted — and nothing about
 * the command's output would say so.
 *
 * The rule is the surface client's (`transportRefusalOf`), which throws on the
 * same URL; this renders its answer before any client is created.
 */
function assertTransportSafe(parsed: URL, appUrl: string): void
{
    const refusal = transportRefusalOf(parsed);

    if (refusal === null)
    {
        return;
    }

    if (refusal === 'cleartext-http')
    {
        console.error(chalk.red(`❌ Refusing to talk to ${appUrl} over http.`));
        console.error(chalk.gray('   An administrator password and an ops token cross this connection, and http sends both in the clear.'));
        console.error(chalk.gray('   Use https. http is allowed only against localhost.'));
        process.exit(1);
    }

    console.error(chalk.red(`❌ App URL must be https, got "${parsed.protocol}//".`));
    console.error(chalk.gray('   The ops surface is reached over HTTP(S) — http is allowed only against localhost.'));
    process.exit(1);
}

/**
 * The app URL every `spfn ops` command talks to, as given.
 *
 * Surrounding whitespace — a trailing space or `\r` an env file supplies — is
 * removed before the check: `new URL()` ignores it, but each request's path is
 * joined onto the string itself, so a URL checked with it would be sent with
 * the space in its middle. Nothing else is rewritten; a base path, a trailing
 * slash and the host's case are kept as given. A `--app` that is empty once
 * trimmed is a flag not given, as for `--token`: `SPFN_OPS_APP` is read.
 */
export function resolveAppUrl(options: OpsTargetOptions): string
{
    const appUrl = options.app?.trim() || process.env.SPFN_OPS_APP?.trim();

    if (!appUrl)
    {
        console.error(chalk.red('❌ No app URL. Pass --app <url> or set SPFN_OPS_APP.'));
        process.exit(1);
    }

    let parsed: URL;

    try
    {
        parsed = new URL(appUrl);
    }
    catch
    {
        console.error(chalk.red(`❌ Invalid app URL: ${withoutUserinfo(appUrl)}`));
        process.exit(1);
    }

    assertNoCredentials(parsed);
    assertTransportSafe(parsed, appUrl);

    return appUrl;
}

/**
 * Refuse an app URL that names a user or a password.
 *
 * `spfn ops` presents its own credential, and `fetch` will not build a request
 * from such a URL: its refusal quotes the URL, password included, under a
 * stack trace. This line shows the URL without them.
 */
function assertNoCredentials(parsed: URL): void
{
    if (parsed.username === '' && parsed.password === '')
    {
        return;
    }

    const shown = new URL(parsed.href);
    shown.username = '';
    shown.password = '';
    console.error(chalk.red(`❌ The app URL carries a user name or password: ${shown.href}`));
    console.error(chalk.gray('   spfn ops presents its own credential. Remove them from --app / SPFN_OPS_APP.'));
    process.exit(1);
}

export function appAccount(appUrl: string): string
{
    return new URL(appUrl).host;
}

/**
 * Resolution order: `--token` flag → `SPFN_OPS_TOKEN` → macOS keychain item
 * for the app host.
 */
export async function resolveToken(options: OpsTargetOptions, appUrl: string): Promise<string>
{
    const found = await findToken(options, appUrl);

    if (found === null)
    {
        console.error(chalk.red('❌ No ops token found.'));
        console.error(chalk.gray('   Pass --token, set SPFN_OPS_TOKEN, or store one with: spfn ops token store --app <url>'));
        process.exit(1);
    }

    return carriable(found);
}

/**
 * The first token named, without surrounding whitespace.
 *
 * A token never contains whitespace, so what surrounds one is not part of it:
 * the `\r` an env file written on Windows leaves, a newline pasted along.
 */
async function findToken(options: OpsTargetOptions, appUrl: string): Promise<FoundToken | null>
{
    const flag = options.token?.trim();
    if (flag)
    {
        return { value: flag, from: '--token' };
    }

    const env = process.env.SPFN_OPS_TOKEN?.trim();
    if (env)
    {
        return { value: env, from: 'SPFN_OPS_TOKEN' };
    }

    const stored = keychainSupported() ? (await readKeychain(appUrl))?.trim() : undefined;

    return stored ? { value: stored, from: `the keychain item for ${appAccount(appUrl)}` } : null;
}

async function readKeychain(appUrl: string): Promise<string | null>
{
    // A keychain that cannot be read is not the same as one holding
    // nothing: a locked keychain, or a denied access prompt, rejects here.
    // Left uncaught it reaches the CLI's top-level handler, which prints
    // the raw error object — so the operator gets a stack trace where the
    // answer is one flag away.
    return await loadOpsToken(appAccount(appUrl)).catch((err: unknown) =>
    {
        console.error(chalk.yellow(
            `⚠️  Could not read the keychain (${err instanceof Error ? err.message : String(err)}).`,
        ));
        console.error(chalk.gray('   Unlock it, or pass --token / set SPFN_OPS_TOKEN for this run.'));

        return null;
    });
}

/**
 * Refuse a token a header cannot carry, naming where it came from.
 *
 * `fetch` would refuse to build the request, and its refusal quotes the whole
 * `Authorization` header — the token — under a stack trace.
 */
function carriable(token: FoundToken): string
{
    if (UNCARRIABLE.test(token.value))
    {
        console.error(chalk.red(`❌ The ops token from ${token.from} holds a character an HTTP header cannot carry.`));
        console.error(chalk.gray('   Copy it again from where it was issued, or issue a new one with: spfn ops token issue'));
        process.exit(1);
    }

    return token.value;
}

/** Repeatable `k=v` option collector. */
export function collectKeyValue(entry: string, previous: Record<string, string>): Record<string, string>
{
    const separator = entry.indexOf('=');
    if (separator <= 0)
    {
        console.error(chalk.red(`❌ Expected k=v, got: ${entry}`));
        process.exit(1);
    }

    return {
        ...previous,
        [entry.slice(0, separator)]: entry.slice(separator + 1),
    };
}
