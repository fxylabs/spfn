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
 * The long poll meets what any long poll meets: a proxy or load balancer cuts
 * it, a deploy resets it, the app sheds load. Each of those is asked again,
 * after the interval, until the code runs out. An answer lost that way may
 * have been the page's approval, which registers the key in its own
 * transaction, so a run that is then refused in any way but the page's own, is
 * stopped, or runs out the code's expiry signs its key out.
 *
 * Never printed: the device code, the private key, the signed request token,
 * and the approved answer's email. The app's text reaches the terminal only
 * cleaned (`AppRefusalError`).
 */

import prompts from 'prompts';
import chalk from 'chalk';
import { setTimeout as sleep } from 'node:timers/promises';
import { abort } from './abort.js';
import { loadAuthCrypto, type ClientKeyPair } from './auth-crypto.js';
import { joinUrl } from './client.js';
import { openInBrowser, worthOpening } from './browser.js';
import { plain } from './plain.js';
import {
    AppAnswerError,
    AppRefusalError,
    clockTime,
    closeAdminSession,
    postJson,
    warnStillSignedIn,
    type AdminSession,
} from './admin-session.js';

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
    /** How long to wait between polls, unless an answer says otherwise. */
    intervalMillis: number;
    keyLifetimeMillis: number;
}

/**
 * One poll's outcome: the page's answer, or how long to wait before asking
 * again and whether an answer lost on the way still leaves it unknown if this
 * terminal was let in.
 */
type PollTurn =
    | { answer: any }
    | { waitMillis: number; lost: boolean };

/**
 * After a lost answer, a poll was refused in a way that explains nothing about
 * it, or the wait ended: the lost answer may have let this terminal in. Its
 * message is first what the app answered, if anything, then what the run did.
 */
class LostAnswerError extends Error
{}

const LOST_ANSWER = 'The connection dropped while the page\'s answer was on its way.';

/** Ctrl-C while the terminal is coming in; see `watchInterrupts`. */
export interface Interrupts
{
    signal: AbortSignal;
    /** Set once the code is sent: from then on the page holds a link for this terminal. */
    redeemed: boolean;
    dispose(): void;
}

const NARROWED_REACH = 'opsTokens';

const CODE_RAN_OUT = 'The code ran out, was cancelled on the page, or the page\'s session ended, '
    + 'before this terminal was let in.';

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
        throw new Error('The app offers a terminal page, but its answer names no usable page, reach and key lifetime: '
            + 'its terminal read is answering something this CLI cannot use. Whoever runs the app: check '
            + 'SPFN_AUTH_TERMINAL_LINK_PATH, and what sits in front of the app.');
    }

    return { pageUrl: pageUrl!, maxKeyLifetimeMillis: answer.maxKeyLifetimeMillis };
}

/**
 * SIGINT and SIGTERM while the terminal comes in or works.
 *
 * Before the code is sent there is nothing to undo, so the run ends at once.
 * After it, the requests in flight are aborted and the flow says what is true
 * where it stands: before collection nothing was let in and the page can still
 * refuse, unless an answer was lost, when the key is signed out first; after
 * collection the key is signed out first. A second signal ends the run at once,
 * whatever is still pending.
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
    const sign = (): AdminSession => ({
        authorization: `Bearer ${generateClientToken({ keyId: keyPair.keyId }, keyPair.privateKey, keyPair.algorithm, {
            expiresIn: '5m',
        })}`,
        keyId: keyPair.keyId,
    });

    interrupts.redeemed = true;

    const link = await redeem(appUrl, code, keyPair, page, interrupts.signal).catch(leaveUncollected(interrupts));
    const approved = await collect(appUrl, link, interrupts.signal)
        .catch(signOutAfterLostAnswer(appUrl, sign, link, interrupts.signal))
        .catch(leaveUncollected(interrupts));
    const signed = sign();

    await refuseUnheldKey(appUrl, signed, approved, link, interrupts.signal);
    console.log(chalk.green(`✅ Let in (user ${plain(String(approved.userId))}) until ${clockTime(approved.keyExpiresAtMillis)}.`));

    return { ...signed, link: { signal: interrupts.signal, keyExpiresAtMillis: approved.keyExpiresAtMillis } };
}

/**
 * Where the page is. With `--code` the operator has already been there for the
 * code, so they are told only that the number goes there next, and the page is
 * not opened again: a second tab's "Let a terminal in" would issue a newer code
 * and end the one being redeemed.
 */
function announcePage(page: TerminalPage, door: LinkDoor): void
{
    if (door.code === undefined)
    {
        console.log('This app lets a terminal in from its own page. In your browser, open');
        console.log(chalk.bold(`   ${page.pageUrl.href}`));
        console.log('sign in, choose "Let a terminal in", and type the code it shows here.');
    }
    else
    {
        console.log('Using the code from --code. The number this terminal shows next is typed on the app\'s page:');
        console.log(chalk.bold(`   ${page.pageUrl.href}`));
    }

    if (!worthOpening(page.pageUrl))
    {
        console.log(chalk.yellow('This page is plain http to another machine, so it is not opened here: '
            + 'the CLI refuses such an address for --app.'));
    }
    else if (door.browser && door.code === undefined)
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

/** Redeem the code with this terminal's key; check 2 stands between its answer and the number. */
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

    refuseUnfitLink(answer, page);
    announceNumber(answer);

    return answer;
}

/**
 * Check 2: redeem's echo holds the key to ops tokens, no longer than the page
 * offered, and its answer carries the code's expiry and a positive whole poll
 * interval — the server always sends both, so an answer without them is not
 * this package's server. Either way the code is spent and the page shows this
 * terminal, so the operator is told to refuse it there.
 */
function refuseUnfitLink(answer: any, page: TerminalPage): void
{
    const narrowed = answer.reach === NARROWED_REACH
        && Number.isInteger(answer.keyLifetimeMillis) && answer.keyLifetimeMillis > 0
        && answer.keyLifetimeMillis <= page.maxKeyLifetimeMillis;

    if (!narrowed)
    {
        throw new Error('The app took the code without holding this terminal to ops tokens for at most '
            + `${duration(page.maxKeyLifetimeMillis)}, so this terminal shows no number and will not be let in. `
            + 'Press Refuse on the page.');
    }

    const usable = Number.isInteger(answer.expiresAtMillis)
        && Number.isInteger(answer.intervalMillis) && answer.intervalMillis > 0;

    if (!usable)
    {
        throw new Error('The app took the code, but its answer to it is something this CLI cannot use, '
            + 'so this terminal shows no number and will not be let in. Press Refuse on the page.');
    }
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

/**
 * Long-poll until the page has answered. A poll that did not reach an answer —
 * a network error, a 429, a 5xx — is asked again like a pending one, and no
 * poll starts once redeem's expiry has passed. Each turn says whether an
 * answer is lost and not since settled.
 */
async function collect(appUrl: string, link: RedeemedLink, signal: AbortSignal): Promise<any>
{
    let lost = false;

    for (;;)
    {
        const turn: PollTurn = await postJson(appUrl, '/_auth/device/link/poll', {
            deviceCode: link.deviceCode,
            waitMillis: POLL_WAIT_MILLIS,
        }, undefined, signal).then(answered(link), setback(link, signal, lost));

        if ('answer' in turn)
        {
            return turn.answer;
        }

        lost = turn.lost;
        await pollAgainAfter(turn.waitMillis, link, signal).catch((err: unknown) =>
        {
            throw endOfWait(err, lost);
        });
    }
}

/**
 * A pending answer waits its own interval — `0` is "ask again now" — or,
 * carrying none, redeem's. It settles an answer lost before it: the approved
 * poll consumes the link in the transaction that registers the key, so a link
 * still pending registered none.
 */
function answered(link: RedeemedLink): (answer: any) => PollTurn
{
    return (answer) =>
    {
        if (answer.status !== 'pending')
        {
            return { answer };
        }

        const waitMillis = Number.isInteger(answer.intervalMillis) && answer.intervalMillis >= 0
            ? answer.intervalMillis
            : link.intervalMillis;

        return { waitMillis, lost: false };
    };
}

/**
 * A poll that failed. A network error, a 429 and a 5xx are asked again, after
 * `Retry-After` where the answer carries one, else redeem's interval; a network
 * error and a 5xx may have lost the page's answer on its way, and a 429 leaves
 * an earlier loss as it stands. A refusal the page names comes only from a link
 * never consumed, so it is what the page did either way. Any other refusal is
 * the app's answer, and after a lost answer it explains nothing about it — a
 * spent link is what a lost approval leaves behind.
 */
function setback(link: RedeemedLink, signal: AbortSignal, lost: boolean): (err: unknown) => PollTurn
{
    return (err) =>
    {
        if (signal.aborted)
        {
            throw endOfWait(err, lost);
        }
        if (!(err instanceof AppAnswerError))
        {
            return { waitMillis: link.intervalMillis, lost: true };
        }
        if (err.status === 429 || err.status >= 500)
        {
            return { waitMillis: err.retryAfterMillis ?? link.intervalMillis, lost: lost || err.status >= 500 };
        }

        const named = pageRefusal(err);

        if (named !== undefined)
        {
            throw new Error(named);
        }

        throw lost ? new LostAnswerError(err.message) : err;
    };
}

/**
 * The wait ended by Ctrl-C or by the code's expiry. After a lost answer that
 * says nothing about the page: the lost answer may have let this terminal in.
 */
function endOfWait(err: unknown, lost: boolean): unknown
{
    return lost ? new LostAnswerError() : err;
}

/** Wait before the next poll, or end here if that poll would start after the code ran out. */
async function pollAgainAfter(waitMillis: number, link: RedeemedLink, signal: AbortSignal): Promise<void>
{
    if (Date.now() + waitMillis >= link.expiresAtMillis)
    {
        throw new Error(CODE_RAN_OUT);
    }

    await sleep(waitMillis, undefined, { signal });
}

/**
 * What the page did, in the terminal's words: the refusals only a link that was
 * never consumed is answered with. `undefined` for any other.
 */
function pageRefusal(err: AppAnswerError): string | undefined
{
    if (!(err instanceof AppRefusalError))
    {
        return undefined;
    }

    return {
        DeviceLinkWrongMatchError: 'The number typed on the page was not this terminal\'s. Nothing was let in.',
        DeviceLinkDeniedError: 'Refused on the page. Nothing was let in.',
        DeviceLinkExpiredError: CODE_RAN_OUT,
        SignInRefusedError: `The app refused this terminal's sign-in (${plain(String(err.details?.code ?? err.message))}).`,
    }[err.type ?? ''];
}

/**
 * After a lost answer the app refused the poll in a way the page does not name,
 * or the wait ended: the page may have let this terminal in, and this run holds
 * the key's private half. It signs the key out, best effort — a 401 is the app
 * saying it never registered the key — and says what the app answered and what
 * is known.
 */
function signOutAfterLostAnswer(
    appUrl: string,
    sign: () => AdminSession,
    link: RedeemedLink,
    signal: AbortSignal,
): (err: unknown) => Promise<never>
{
    return async (err) =>
    {
        if (!(err instanceof LostAnswerError))
        {
            throw err;
        }

        const signedOut = await signOutIfLetIn(appUrl, {
            ...sign(),
            link: { signal, keyExpiresAtMillis: link.expiresAtMillis + link.keyLifetimeMillis },
        });

        throw new LostAnswerError(`${err.message ? `${err.message}\n   ` : ''}${LOST_ANSWER} `
            + `${signedOut ? 'If this terminal was let in, it has been signed out. ' : ''}Run the command again.`);
    };
}

/** `logout` with a key that may never have been registered; `false` if it may still be. */
async function signOutIfLetIn(appUrl: string, session: AdminSession): Promise<boolean>
{
    const refusal = await postJson(appUrl, '/_auth/logout', {}, session.authorization).then(() => null, (err: unknown) => err);

    if (refusal === null || (refusal instanceof AppRefusalError && refusal.status === 401))
    {
        return true;
    }

    warnStillSignedIn(session, refusal);

    return false;
}

/**
 * A failure before collection. Ctrl-C says what is true: the link is redeemed,
 * so the page still shows this terminal and can refuse it; the run never polls
 * again, so even a later confirm registers nothing. After a lost answer that
 * is not known, and the key is signed out by the time this runs.
 */
function leaveUncollected(interrupts: Interrupts): (err: unknown) => never
{
    return (err) =>
    {
        if (interrupts.signal.aborted && err instanceof LostAnswerError)
        {
            console.error(chalk.yellow(`Stopped. ${err.message}`));
            process.exit(130);
        }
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
async function refuseUnheldKey(
    appUrl: string,
    session: AdminSession,
    approved: any,
    link: RedeemedLink,
    signal: AbortSignal,
): Promise<void>
{
    const held = approved.keyReach === NARROWED_REACH
        && Number.isInteger(approved.keyExpiresAtMillis)
        && approved.keyExpiresAtMillis <= link.expiresAtMillis + link.keyLifetimeMillis;

    if (held)
    {
        return;
    }

    await closeAdminSession(appUrl, session);

    if (signal.aborted)
    {
        process.exit(130);
    }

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
