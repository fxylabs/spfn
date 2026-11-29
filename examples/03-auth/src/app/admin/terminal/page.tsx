import { authApi } from '@spfn/auth';
import { protectPage } from '@/lib/protect-page';
import { TerminalLink } from './terminal-link';

export const dynamic = 'force-dynamic';

/**
 * /admin/terminal — where an administrator lets a terminal in: `spfn ops token issue`
 * reads this page's URL from `GET /_auth/device/link/terminal` (declared by
 * `SPFN_AUTH_TERMINAL_LINK_PATH` in .env.server) and sends its operator here instead of
 * asking for a password. next.config.ts serves it with `frame-ancestors 'none'` and
 * `no-store`: it shows a code and takes a number.
 *
 * It needs `ops:token:issue`, the permission `POST /_auth/ops-tokens` requires — the
 * seeded `superadmin` holds it. A seeded administrator first arrives here with the
 * password from the environment, and is sent to change it.
 */
export default async function TerminalPage()
{
    const session = await protectPage('/admin/terminal');

    if (!session.permissions.some(permission => permission.name === 'ops:token:issue'))
    {
        return <Frame>This page lets a terminal in to issue ops tokens. Your account may not issue them.</Frame>;
    }

    const terminal = await authApi.getDeviceLinkTerminal.call({});

    if (!terminal.offered)
    {
        return <Frame>This app offers no terminal page: set SPFN_AUTH_TERMINAL_LINK_PATH in .env.server.</Frame>;
    }

    // Bound to a passkey: the terminal will list and revoke, and not issue
    const binding = await authApi.getSessionBinding.call();

    return (
        <Frame>
            <TerminalLink maxKeyLifetimeMillis={terminal.maxKeyLifetimeMillis} bound={binding.mode === 'passkey'} />
        </Frame>
    );
}

function Frame({ children }: { children: React.ReactNode })
{
    return (
        <main style={{ maxWidth: 620, margin: '0 auto', padding: '5rem 1.5rem', fontFamily: 'ui-sans-serif, system-ui, sans-serif' }}>
            <h1 style={{ fontSize: '1.5rem', fontWeight: 600 }}>Let a terminal in</h1>
            <section style={{ marginTop: '1.5rem', padding: '1.25rem', border: '1px solid #e5e5e5', borderRadius: 8 }}>
                {children}
            </section>
            <p style={{ marginTop: '1.5rem', color: '#666' }}><a href="/admin">← Admin</a></p>
        </main>
    );
}
