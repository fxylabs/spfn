/**
 * @spfn/auth - The app's terminal link page
 *
 * A terminal cannot run the second step of an administrator's sign-in, so it
 * comes in by a narrowed device link the administrator issues from a page of
 * the app. The terminal has to learn where that page is before any code
 * exists, and only the app knows: it says so with
 * `SPFN_AUTH_TERMINAL_LINK_PATH`, which has no default because declaring it is
 * the app's statement that the page exists.
 *
 * The page's URL is built from the configured app URL — the source emailed
 * links use — and never from the request, whose `Host` and
 * `X-Forwarded-Host` the caller writes.
 */

import { env } from '@spfn/auth/config';

import { pagePathOf } from '../../lib/return-path';
import type { KeyReach } from '../types';
import { configuredAppUrl, resolveAppUrl } from './app-url';
import { isChannelEnabled } from './channels-config';
import { getMfaConfig } from './config';

/** The reach a link issued from the terminal page states. */
const TERMINAL_REACH: KeyReach = 'opsTokens';

/**
 * What `GET /_auth/device/link/terminal` answers: whether the app offers a
 * terminal page and, when it does, where it is and what a link from it hands
 * over.
 */
export type TerminalLinkPage =
    | { offered: false }
    | {
        offered: true;
        /** The page on the app's configured URL. */
        pageUrl: string;
        /** The reach the page's link states. */
        reach: KeyReach;
        /** The most a narrowed key may live: the step-up window `device/link/issue` caps at. */
        maxKeyLifetimeMillis: number;
    };

/**
 * The app's terminal page, or `{ offered: false }` when the app declares none.
 * A value that names no page is refused at boot
 * (`assertTerminalLinkPageConsistent`), so a running server never reads one.
 */
export function terminalLinkPage(): TerminalLinkPage
{
    const declared = env.SPFN_AUTH_TERMINAL_LINK_PATH;
    const path = declared ? pagePathOf(declared) : null;

    if (path === null)
    {
        return { offered: false };
    }

    return {
        offered: true,
        pageUrl: `${resolveAppUrl().replace(/\/$/, '')}${path}`,
        reach: TERMINAL_REACH,
        maxKeyLifetimeMillis: getMfaConfig().stepUpWindowMs,
    };
}

/**
 * Refuse boot when `SPFN_AUTH_TERMINAL_LINK_PATH` is set but the read could not
 * answer it honestly: with no app URL to build the page on, with a value that
 * names no page on the app, or while the `deviceLink` channel that serves the
 * read and the link is off. Silent when the variable is not set.
 *
 * Called from `afterInfrastructure`, after the channels are configured.
 */
export function assertTerminalLinkPageConsistent(): void
{
    const declared = env.SPFN_AUTH_TERMINAL_LINK_PATH;

    if (!declared)
    {
        return;
    }

    if (!isChannelEnabled('deviceLink'))
    {
        throw new Error('SPFN_AUTH_TERMINAL_LINK_PATH is set, but the deviceLink channel is off, so neither the '
            + 'terminal read nor the link it leads to is served. Turn channels.deviceLink back on in '
            + 'createAuthLifecycle({ channels }), or unset SPFN_AUTH_TERMINAL_LINK_PATH.');
    }

    if (!configuredAppUrl())
    {
        throw new Error('SPFN_AUTH_TERMINAL_LINK_PATH is set, but no app URL is, so there is no page URL to answer. '
            + 'Set NEXT_PUBLIC_SPFN_APP_URL or SPFN_APP_URL to the origin the app is served from.');
    }

    if (pagePathOf(declared) === null)
    {
        throw new Error('SPFN_AUTH_TERMINAL_LINK_PATH names no page on the app. Set it to the page\'s path, '
            + 'e.g. /admin/terminal.');
    }
}
