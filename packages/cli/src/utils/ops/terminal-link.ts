/**
 * A terminal let in through the app's own page (#524)
 *
 * A password sign-in cannot complete a second step: a terminal runs no WebAuthn
 * ceremony, and an enrolled account signing in on a key the server has not seen
 * is answered 202. So an app that declares a terminal page lets the terminal in
 * the other way round, by device link: the browser signs in, does whatever
 * second step the account has, and shows a code; the terminal redeems it with
 * a fresh key and shows a number, which the operator types on the page.
 *
 * The key such a link registers is narrowed by its issuer — held to ops tokens,
 * for at most the step-up window — and the CLI never ends up holding a full key.
 * Three checks see to it, the first two before anything can be registered (a
 * key is registered only by a poll after a confirm):
 *
 * 1. the terminal read answers `offered: true`, which only a server that
 *    narrows can;
 * 2. redeem echoes `reach: 'opsTokens'` and a `keyLifetimeMillis` no larger
 *    than the read's maximum, or no number is shown and nothing is polled —
 *    an older server ignores `reach` and issues an ordinary link;
 * 3. the approved poll carries `keyReach: 'opsTokens'` and a key expiry within
 *    redeem's bound, or the key is signed out at once — the poll can land on
 *    an older instance mid-deploy.
 *
 * Never printed: the device code, the private key, the signed request token,
 * and the approved answer's email. The app's text reaches the terminal only
 * cleaned (`AppRefusalError`).
 */

import prompts from 'prompts';
import chalk from 'chalk';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadAuthCrypto, type ClientKeyPair } from './auth-crypto.js';
import { joinUrl } from './client.js';
import { openInBrowser } from './browser.js';
import { plain } from './plain.js';
import { AppRefusalError, abort, clockTime, closeAdminSession, postJson, type AdminSession } from './admin-session.js';

/** How the command was told to come in, from its flags. */
export interface LinkDoor
{
    /** `--code`: the code from the page, for a run with no terminal to type it into. */
    code?: string;
    /** `--no-browser` sets this false. */
    browser: boolean;
}

/** The app's terminal page, as `GET /_auth/device/link/terminal` offers it. */
export interface TerminalPage
{
    pageUrl: URL;
    maxKeyLifetimeMillis: number;
}

interface RedeemedLink
{
    deviceCode: string;
    matchNumber: number;
    expiresAtMillis: number;
    keyLifetimeMillis: number;
}

/** Ctrl-C while the terminal is coming in; see `watchInterrupts`. */
export interface Interrupts
{
    signal: AbortSignal;
    /** Set once the code is sent: from then on the page holds a link for this terminal. */
    redeemed: boolean;
    dispose(): void;
}

const NARROWED_REACH = 'opsTokens';

/**
 * How long one poll asks the server to hold it while the page has not
 * answered. The server caps it at `deviceAuth.maxWaitMs`, 20 s by default;
 * asking for that default is the auth README's own loop.
 */
const POLL_WAIT_MILLIS = 20_000;

/**
 * Whether the app lets a terminal in through its own page. `null` for any answer
 * but `offered: true` — an older server's 404, the `deviceLink` channel off,
 * `offered: false` — so the command signs in with the password as before.
 */
export async function readTerminalPage(appUrl: string): Promise<TerminalPage | null>
{
    const response = await fetch(joinUrl(appUrl, '/_auth/device/link/terminal'));
    const answer: any = response.ok ? await response.json().catch(() => null) : null;

    if (answer?.offered !== true)
    {
        return null;
    }

    const pageUrl = URL.canParse(answer.pageUrl) ? new URL(answer.pageUrl) : null;
    const usable = (pageUrl?.protocol === 'https:' || pageUrl?.protocol === 'http:')
        && answer.reach === NARROWED_REACH
        && Number.isInteger(answer.maxKeyLifetimeMillis) && answer.maxKeyLifetimeMillis > 0;

    if (!usable)
    {
        throw new Error('The app offers a terminal page, but its answer names no usable page, reach and key lifetime.');
    }

    return { pageUrl: pageUrl!, maxKeyLifetimeMillis: answer.maxKeyLifetimeMillis };
}

/**
 * SIGINT and SIGTERM while the terminal comes in or works.
 *
 * Before the code is sent there is nothing to undo, so the run ends at once.
 * After it, the requests in flight are aborted and the flow says what is true
 * where it stands: before collection nothing was let in and the page can still
 * refuse; after it the key is signed out first. A second signal ends the run at
 * once, whatever is still pending.
 */
export function watchInterrupts(): Interrupts
{
    const controller = new AbortController();
    const interrupts: Interrupts = { signal: controller.signal, redeemed: false, dispose };

    function onSignal(): void
    {
        if (!interrupts.redeemed || controller.signal.aborted)
        {
            process.exit(130);
        }

        controller.abort();
    }

    function dispose(): void
    {
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
    }

    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    return interrupts;
}

/**
 * Let this terminal in through the page and return its session. Every way it
 * can fail ends the run here: before collection there is no key to sign out.
 */
export async function openLinkedSession(
    appUrl: string,
    page: TerminalPage,
    door: LinkDoor,
    interrupts: Interrupts,
): Promise<AdminSession>
{
    const { generateKeyPair, generateClientToken } = await loadAuthCrypto().catch(abort);

    announcePage(page, door);

    const code = await readCode(page, door);
    const keyPair = generateKeyPair('ES256');

    interrupts.redeemed = true;

    const link = await redeem(appUrl, code, keyPair, page, interrupts.signal).catch(leaveUncollected(interrupts));
    const approved = await collect(appUrl, link, interrupts.signal).catch(leaveUncollected(interrupts));
    const token = generateClientToken({ keyId: keyPair.keyId }, keyPair.privateKey, keyPair.algorithm, {
        expiresIn: '5m',
    });
    const signed: AdminSession = { authorization: `Bearer ${token}`, keyId: keyPair.keyId };

    await refuseUnheldKey(appUrl, signed, approved, link);
    console.log(chalk.green(`✅ Let in (user ${plain(String(approved.userId))}) until ${clockTime(approved.keyExpiresAtMillis)}.`));

    return { ...signed, link: { signal: interrupts.signal, keyExpiresAtMillis: approved.keyExpiresAtMillis } };
}

function announcePage(page: TerminalPage, door: LinkDoor): void
{
    console.log('This app lets a terminal in from its own page. In your browser, open');
    console.log(chalk.bold(`   ${page.pageUrl.href}`));
    console.log('sign in, choose "Let a terminal in", and type the code it shows here.');

    if (door.browser)
    {
        openInBrowser(page.pageUrl);
    }
}

/**
 * The code from `--code`, or typed at a prompt. `prompts` ends the process with
 * status 0 when it cannot read, so a run with no terminal and no `--code` is
 * refused before anything is redeemed.
 */
async function readCode(page: TerminalPage, door: LinkDoor): Promise<string>
{
    if (door.code !== undefined)
    {
        return door.code;
    }

    if (!process.stdin.isTTY)
    {
        abort(new Error(`This command reads the code shown on ${page.pageUrl.href}, and this run has no terminal `
            + 'to read it from. Run it in a terminal, or pass --code.'));
    }

    let cancelled = false;
    const { code } = await prompts(
        { type: 'text', name: 'code', message: 'Code from the page:' },
        {
            onCancel: () =>
            {
                cancelled = true;
            },
        },
    );

    if (cancelled)
    {
        process.exit(130);
    }

    return String(code ?? '');
}

/** Check 2: redeem's echo holds the key to ops tokens, no longer than the page offered. */
async function redeem(
    appUrl: string,
    userCode: string,
    keyPair: ClientKeyPair,
    page: TerminalPage,
    signal: AbortSignal,
): Promise<RedeemedLink>
{
    const answer = await postJson(appUrl, '/_auth/device/link/redeem', {
        userCode,
        publicKey: keyPair.publicKey,
        keyId: keyPair.keyId,
        fingerprint: keyPair.fingerprint,
        algorithm: keyPair.algorithm,
        deviceName: 'spfn CLI',
        platform: 'desktop',
    }, undefined, signal).catch(inRedeemTerms);

    const narrowed = answer.reach === NARROWED_REACH
        && Number.isInteger(answer.keyLifetimeMillis) && answer.keyLifetimeMillis > 0
        && answer.keyLifetimeMillis <= page.maxKeyLifetimeMillis
        && Number.isInteger(answer.expiresAtMillis);

    if (!narrowed)
    {
        throw new Error('The app took the code without holding this terminal to ops tokens for at most '
            + `${duration(page.maxKeyLifetimeMillis)}, so this terminal shows no number and will not be let in. `
            + 'Press Refuse on the page.');
    }

    announceNumber(answer);

    return answer;
}

function inRedeemTerms(err: unknown): never
{
    if (err instanceof AppRefusalError && err.status === 404)
    {
        throw new Error('The app did not accept that code: mistyped, run out, or used by another device first. '
            + 'If you typed it right, someone else may have it — press Refuse or issue a new code.');
    }

    throw err;
}

function announceNumber(link: RedeemedLink): void
{
    console.log(chalk.bold(`On the page, type the number ${plain(String(link.matchNumber))}.`));
    console.log(`The page lets this terminal issue, list and revoke ops tokens as you, for ${duration(link.keyLifetimeMillis)}.`);
    console.log(chalk.gray(`Waiting for the page — the code runs out at ${clockTime(link.expiresAtMillis)}. Ctrl-C stops.`));
}

/** Long-poll until the page has answered. */
async function collect(appUrl: string, link: RedeemedLink, signal: AbortSignal): Promise<any>
{
    let answer;

    do
    {
        answer = await postJson(appUrl, '/_auth/device/link/poll', {
            deviceCode: link.deviceCode,
            waitMillis: POLL_WAIT_MILLIS,
        }, undefined, signal).catch(inPollTerms);

        if (answer.status === 'pending' && answer.intervalMillis > 0)
        {
            await sleep(answer.intervalMillis, undefined, { signal });
        }
    }
    while (answer.status === 'pending');

    return answer;
}

/** What the page did, in the terminal's words. */
function inPollTerms(err: unknown): never
{
    if (!(err instanceof AppRefusalError))
    {
        throw err;
    }

    throw new Error({
        DeviceLinkWrongMatchError: 'The number typed on the page was not this terminal\'s. Nothing was let in.',
        DeviceLinkDeniedError: 'Refused on the page. Nothing was let in.',
        DeviceLinkExpiredError: 'The code ran out, or the page\'s session ended, before this terminal was let in.',
        SignInRefusedError: `The app refused this terminal's sign-in (${plain(String(err.details?.code ?? err.message))}).`,
    }[err.type ?? ''] ?? err.message);
}

/**
 * A failure before collection. Ctrl-C says what is true: the link is redeemed,
 * so the page still shows this terminal and can refuse it; the run never polls
 * again, so even a later confirm registers nothing.
 */
function leaveUncollected(interrupts: Interrupts): (err: unknown) => never
{
    return (err) =>
    {
        if (interrupts.signal.aborted)
        {
            console.error(chalk.yellow('Stopped. Nothing was let in. The page still shows this terminal; press Refuse there.'));
            process.exit(130);
        }

        abort(err);
    };
}

/**
 * Check 3: the key the poll registered is held to ops tokens, and expires no
 * later than redeem said it could — both by the server's clock. Otherwise the
 * terminal holds more than the page offered, and the key is signed out at once,
 * as a session whose expiry is not known.
 */
async function refuseUnheldKey(appUrl: string, session: AdminSession, approved: any, link: RedeemedLink): Promise<void>
{
    const held = approved.keyReach === NARROWED_REACH
        && Number.isInteger(approved.keyExpiresAtMillis)
        && approved.keyExpiresAtMillis <= link.expiresAtMillis + link.keyLifetimeMillis;

    if (held)
    {
        return;
    }

    await closeAdminSession(appUrl, session);
    abort(new Error('The app let this terminal in without holding its key to ops tokens and to the lifetime the page '
        + 'stated, so it was signed out at once and nothing was done with it.'));
}

/** A key lifetime as the operator reads it: whole minutes, or seconds below one. */
function duration(millis: number): string
{
    const minutes = Math.floor(millis / 60_000);

    if (minutes === 0)
    {
        return `${Math.ceil(millis / 1000)} seconds`;
    }

    return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}
