/**
 * Opening the app's page in the operator's browser
 *
 * Only where a browser would open in front of the person at this terminal, and
 * only for an address worth opening. The URL is printed either way, so declining
 * to open it costs one copy-paste; opening it wrongly — on a remote machine
 * over SSH, on a server with no display, or an address the app should not be
 * using for a sign-in page — puts a page somewhere nobody is looking, or one
 * that should not be trusted, in front of the operator.
 */

import { spawn } from 'node:child_process';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** https, or http to this machine itself. */
function worthOpening(url: URL): boolean
{
    return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));
}

/** A person at a terminal, on this machine, with somewhere to show a window. */
function browserAtHand(): boolean
{
    const env = process.env;
    const local = !env.SSH_CONNECTION && !env.SSH_CLIENT && !env.SSH_TTY;
    const display = process.platform === 'darwin' || process.platform === 'win32'
        || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);

    return Boolean(process.stdin.isTTY && process.stdout.isTTY) && local && display;
}

function opener(url: URL): [string, string[]]
{
    if (process.platform === 'darwin')
    {
        return ['open', [url.href]];
    }
    if (process.platform === 'win32')
    {
        return ['rundll32', ['url.dll,FileProtocolHandler', url.href]];
    }

    return ['xdg-open', [url.href]];
}

/**
 * Open the page when the rules above allow it. A browser that fails to start
 * changes nothing: the URL is already on the screen.
 */
export function openInBrowser(url: URL): void
{
    if (!worthOpening(url) || !browserAtHand())
    {
        return;
    }

    const [command, args] = opener(url);

    spawn(command, args, { stdio: 'ignore', detached: true })
        .on('error', () =>
        {})
        .unref();
}
