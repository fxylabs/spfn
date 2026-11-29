/**
 * Administrator session for `spfn ops token`
 *
 * SPFN authenticates a request with a JWT the client signs itself: the client
 * generates a key pair, hands the public half over at login, and signs each
 * request with the private half. A browser app has the Next.js layer do this;
 * the CLI does it here.
 *
 * The key pair lives in memory for one command. It is generated, used to sign
 * the single call that follows, and signed out (`POST /_auth/logout`, which
 * revokes the key the request signs with) before the command ends — whether
 * the call succeeded or not. Nothing is written to disk, so a run killed
 * outright leaves a registered public key whose private half is gone; that key
 * is useless to anyone, but it sits in the administrator's device list until
 * the server's own key expiry (90 days) removes it.
 *
 * A 2xx from the sign-in is not by itself a session. The answer is a
 * `LoginResult`, and the CLI reads it: a 202 (`mfaRequired`) registered the key
 * inactive, waiting for a second step a terminal cannot take, and a 200 can
 * carry a session that every ops-token route refuses.
 */

import prompts from 'prompts';
import chalk from 'chalk';
import { loadAuthCrypto } from './auth-crypto.js';
import { joinUrl } from './client.js';
import { plain } from './plain.js';
import { openLinkedSession, readTerminalPage, watchInterrupts, type LinkDoor } from './terminal-link.js';

export interface AdminSession
{
    /** Bearer value for `Authorization`, signed with the ephemeral key. */
    authorization: string;
    keyId: string;
    /** Set when the terminal came in through the app's page rather than with a password. */
    link?: LinkedSession;
}

/** What a session let in through the app's terminal page carries besides its signature. */
export interface LinkedSession
{
    /** Aborted by Ctrl-C: every request the session makes is sent with it. */
    signal: AbortSignal;
    /** When the server stops accepting the key, by its own clock. */
    keyExpiresAtMillis: number;
}

/**
 * An answer the CLI cannot use: an HTTP status it reads, and the message made
 * terminal-safe here, where it enters the CLI — whatever prints the error later
 * prints only that. Thrown as is for an answer that is not JSON, which is what
 * a proxy or load balancer in front of the app sends.
 */
export class AppAnswerError extends Error
{
    readonly status: number;
    /** How long the answer's `Retry-After` asks the client to wait, where it carries one. */
    readonly retryAfterMillis?: number;

    constructor(status: number, message: string, retryAfter?: string | null)
    {
        super(plain(message));
        this.name = 'AppAnswerError';
        this.status = status;
        this.retryAfterMillis = millisUntilRetry(retryAfter);
    }
}

/** The app refused a request, in its own JSON error body. */
export class AppRefusalError extends AppAnswerError
{
    /** The error class the app names (`__type`). */
    readonly type?: string;
    /** The app's stable code, where the error has one (`STEP_UP_REQUIRED`). */
    readonly code?: string;
    readonly details?: Record<string, unknown>;

    constructor(status: number, statusText: string, parsed: any, retryAfter?: string | null)
    {
        super(status, String(parsed.message ?? parsed.error ?? `${status} ${statusText}`), retryAfter);
        this.name = 'AppRefusalError';
        this.type = parsed.__type;
        this.code = parsed.code;
        this.details = parsed.details;
    }
}

/** `Retry-After` as milliseconds from now: whole seconds, or an HTTP date. */
function millisUntilRetry(retryAfter?: string | null): number | undefined
{
    if (!retryAfter)
    {
        return undefined;
    }

    const at = /^\d+$/.test(retryAfter) ? Date.now() + Number(retryAfter) * 1000 : Date.parse(retryAfter);

    return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/** The part of `@spfn/auth`'s `LoginResult` that says whether it is a usable session. */
interface LoginResult
{
    /** The key was registered inactive: no session was started. */
    mfaRequired: boolean;
    passwordChangeRequired?: boolean;
    secondFactorEnrolmentRequired?: boolean;
}

/**
 * Read an answer that is supposed to be JSON.
 *
 * A proxy or load balancer in front of the app answers an error with HTML, and
 * `JSON.parse` on that raises a parser's complaint about a `<` — which tells an
 * operator nothing about what went wrong. The status is what matters there, and
 * its reason phrase is the server's text like any other.
 */
async function readAnswer(response: Response): Promise<any>
{
    const text = await response.text();
    const retryAfter = response.headers?.get('retry-after');
    const parsed = parseJson(text);

    if (parsed === undefined)
    {
        throw new AppAnswerError(response.status,
            `The app answered ${response.status} ${response.statusText} with something that is not JSON.`, retryAfter);
    }
    if (!response.ok)
    {
        throw new AppRefusalError(response.status, response.statusText, parsed, retryAfter);
    }

    return parsed;
}

/** The answer's JSON, `{}` for an empty body, `undefined` for one that is not JSON. */
function parseJson(text: string): any
{
    if (!text)
    {
        return {};
    }

    try
    {
        return JSON.parse(text);
    }
    catch
    {
        return undefined;
    }
}

export async function postJson(
    appUrl: string,
    path: string,
    body: unknown,
    authorization?: string,
    signal?: AbortSignal,
): Promise<any>
{
    const response = await fetch(joinUrl(appUrl, path), {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(authorization ? { Authorization: authorization } : {}),
        },
        body: JSON.stringify(body),
        signal,
    });

    return await readAnswer(response);
}

/**
 * Prompt for the administrator's credentials and sign in.
 *
 * The password is read with a hidden prompt and is never echoed, logged, or
 * kept after the request that carries it.
 */
/**
 * `prompts` ends the process with status 0 when it cannot read — a closed
 * stdin, a pipe, a CI step. Signing in would then do nothing and report
 * success, so the absence of a terminal is refused before anything starts.
 */
export function assertInteractive(what: string): void
{
    if (!process.stdin.isTTY)
    {
        console.error(chalk.red(`❌ ${what} needs a terminal to ask for credentials, and this run has none.`));
        console.error(chalk.gray('   Run it from a terminal. Issuance is an operator act, not a pipeline step.'));
        process.exit(1);
    }
}

export async function openAdminSession(appUrl: string): Promise<AdminSession>
{
    // Anything that can refuse the command is checked before a credential is
    // asked for. Being told the package is missing after typing a password is
    // the wrong order.
    const { generateKeyPair, generateClientToken } = await loadAuthCrypto();
    assertInteractive('Signing in as an administrator');

    const answers = await prompts([
        { type: 'text', name: 'email', message: `Administrator email for ${new URL(appUrl).host}` },
        { type: 'password', name: 'password', message: 'Password' },
    ]);

    if (!answers.email || !answers.password)
    {
        throw new Error('Sign-in cancelled.');
    }

    const keyPair = generateKeyPair('ES256');

    const login: LoginResult = await postJson(appUrl, '/_auth/login', {
        email: answers.email,
        password: answers.password,
        publicKey: keyPair.publicKey,
        keyId: keyPair.keyId,
        fingerprint: keyPair.fingerprint,
        algorithm: keyPair.algorithm,
        deviceName: 'spfn CLI',
    });

    // The key is registered inactive and holds only a challenge. Nothing can
    // sign with it, and no call of the CLI's can remove it — the server
    // discards it with the challenge. The way forward is named without saying
    // why the password was used: a server without the terminal read, the
    // channel off and `offered: false` all end here, and the sentence holds
    // for each of them.
    if (login.mfaRequired)
    {
        throw new Error(
            'This account signs in with a second step on a new device, and this command cannot complete it.\n'
            + '   Whoever runs the app can let a terminal in through its own page: on an @spfn/auth that reads '
            + 'SPFN_AUTH_TERMINAL_LINK_PATH, they set it and deploy the page.',
        );
    }

    const token = generateClientToken({ keyId: keyPair.keyId }, keyPair.privateKey, 'ES256', {
        expiresIn: '5m',
    });
    const session = { authorization: `Bearer ${token}`, keyId: keyPair.keyId };

    await refuseRestrictedSession(appUrl, session, login);

    return session;
}

/**
 * The remedies a signed-in session still needs before an ops-token route
 * admits it. Every one of those routes refuses the session until they are done.
 */
function pendingRemedies(login: LoginResult): string[]
{
    return [
        ...(login.passwordChangeRequired ? ['change the password in the app'] : []),
        ...(login.secondFactorEnrolmentRequired ? ['enrol a second factor in the app'] : []),
    ];
}

/**
 * A session the ops-token routes would refuse is signed out at once, and the
 * command stops naming what the account has to do first. The key is live, so
 * it is ended here; `logout` is the one call such a session may make.
 */
async function refuseRestrictedSession(appUrl: string, session: AdminSession, login: LoginResult): Promise<void>
{
    const remedies = pendingRemedies(login);

    if (remedies.length === 0)
    {
        return;
    }

    await closeAdminSession(appUrl, session);

    throw new Error(`This account must ${remedies.join(' and ')} before it can manage ops tokens. Do that, then run this command again.`);
}

/**
 * Sign the ephemeral key out. `logout` revokes the key the request signs with,
 * and unlike `keys/revoke` it admits a session that still has to change its
 * password or enrol a second factor. Best effort: the ops token is already
 * issued by the time this runs, so a failure here is worth a word but not a
 * failed command.
 */
export async function closeAdminSession(appUrl: string, session: AdminSession): Promise<void>
{
    try
    {
        await postJson(appUrl, '/_auth/logout', {}, session.authorization);
    }
    catch (err)
    {
        warnStillSignedIn(session, err);

        return;
    }

    if (session.link)
    {
        console.log(chalk.gray('Signed this terminal out.'));
    }
}

export function warnStillSignedIn(session: AdminSession, err: unknown): void
{
    const reason = err instanceof Error ? err.message : String(err);

    if (session.link)
    {
        console.error(chalk.yellow(
            `⚠️  Could not sign this terminal out (${reason}). `
            + `Its key stops working at ${clockTime(session.link.keyExpiresAtMillis)} by itself.`,
        ));

        return;
    }

    console.error(chalk.yellow(`⚠️  Could not sign out the CLI's temporary key (${reason}).`));
    console.error(chalk.gray('   Its private half ended with this run, so nothing can sign with it; the server stops accepting it at its expiry.'));
}

/** A moment as the operator's clock shows it, to the minute. */
export function clockTime(millis: number): string
{
    const at = new Date(millis);

    return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}

export function abort(err: unknown): never
{
    console.error(chalk.red(`❌ ${err instanceof Error ? err.message : String(err)}`));
    process.exit(1);
}

/**
 * Sign in, run one admin-authenticated call, and sign the ephemeral key out
 * before the command ends — on the failing path as much as the succeeding one.
 *
 * How the terminal comes in is chosen before any credential is asked for. An
 * app that declares a terminal page (`GET /_auth/device/link/terminal` answers
 * `offered: true`) lets it in through that page, by a code its browser shows,
 * and a password is never asked; any other answer — an older server's 404, the
 * channel off, `offered: false` — leaves the password, which cannot complete a
 * second step.
 *
 * The sign-out cannot sit in a `finally` beside a `process.exit()`: exit ends the
 * process synchronously, so the `finally` never runs. A command that failed
 * after signing in — an operator signing in with an account that is not an
 * administrator gets 403 on every attempt — would then leave a registered key
 * behind each time. So the failure is caught, the key signed out, and the
 * exit taken last.
 */
export async function withAdminSession<T>(
    appUrl: string,
    door: LinkDoor,
    run: (session: AdminSession) => Promise<T>,
): Promise<T>
{
    const page = await readTerminalPage(appUrl).catch(abort);

    if (page === null)
    {
        refuseUnusedCode(door);

        return await runSignedIn(appUrl, await openAdminSession(appUrl).catch(abort), run);
    }

    const interrupts = watchInterrupts();

    try
    {
        return await runSignedIn(appUrl, await openLinkedSession(appUrl, page, door, interrupts), run);
    }
    finally
    {
        interrupts.dispose();
    }
}

/**
 * A code was given for a page the app does not offer. Redeeming it anyway would
 * hand a link to a server that cannot hold the key it lets in, so the code is
 * left unused, for the page to cancel.
 */
function refuseUnusedCode(door: LinkDoor): void
{
    if (door.code !== undefined)
    {
        abort(new Error('This app does not offer a terminal page, so the code was not used. Cancel it on the page.'));
    }
}

async function runSignedIn<T>(
    appUrl: string,
    session: AdminSession,
    run: (session: AdminSession) => Promise<T>,
): Promise<T>
{
    let result: T;

    try
    {
        result = await run(session);
    }
    catch (err)
    {
        await closeAdminSession(appUrl, session);
        exitIfInterrupted(session);
        abort(session.link ? inLinkedTerms(err) : err);
    }

    await closeAdminSession(appUrl, session);
    exitIfInterrupted(session);

    return result;
}

/** Ctrl-C after the terminal was let in: signed out by now, so the exit is all that is left. */
function exitIfInterrupted(session: AdminSession): void
{
    if (session.link?.signal.aborted)
    {
        process.exit(130);
    }
}

/**
 * A refusal of the one call, in what it means for a terminal let in by the
 * page: its step-up is the browser's, carried over, and it holds no passkey.
 */
function inLinkedTerms(err: unknown): unknown
{
    if (!(err instanceof AppRefusalError))
    {
        return err;
    }
    if (err.code === 'STEP_UP_REQUIRED')
    {
        return new Error('The second factor proved in the browser ran out before this terminal could use it. '
            + 'Nothing was issued. Run again, and confirm on the page right after stepping up.');
    }
    if (err.code === 'PASSKEY_PROOF_REQUIRED')
    {
        return new Error('This account has session binding on: an ops token is issued only from a browser '
            + 'that holds your passkey. `list` and `revoke` work from here.');
    }

    return err;
}

/** Call an admin-authenticated route with the session's signature. */
export async function adminRequest(
    appUrl: string,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    session: AdminSession,
    body?: unknown,
): Promise<any>
{
    const response = await fetch(joinUrl(appUrl, path), {
        method,
        headers: {
            Authorization: session.authorization,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: session.link?.signal,
    });

    return await readAnswer(response);
}
