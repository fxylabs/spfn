import Link from 'next/link';
import { protectPage } from '@/lib/protect-page';

export const dynamic = 'force-dynamic';

/** The roles that may open /admin: an OR match on exact names — `superadmin` does not imply `admin`. */
const ADMIN_ROLES = ['admin', 'superadmin'];

/**
 * Admin-only screen — reachable with the account seeded via SPFN_AUTH_ADMIN_EMAIL, which
 * gets the `superadmin` role. A signed-in visitor without one of the roles is told so
 * here; sending them to sign in again would change nothing.
 */
export default async function AdminPage()
{
    const role = (await protectPage('/admin')).role?.name;

    if (!role || !ADMIN_ROLES.includes(role))
    {
        return (
            <main style={{ maxWidth: 720, margin: '0 auto', padding: '5rem 1.5rem', fontFamily: 'ui-sans-serif, system-ui, sans-serif' }}>
                <h1 style={{ fontSize: '1.5rem', fontWeight: 600 }}>Admin</h1>
                <p>This area is for administrators. <Link href="/dashboard">← Dashboard</Link></p>
            </main>
        );
    }

    return (
        <main style={{ maxWidth: 720, margin: '0 auto', padding: '5rem 1.5rem', fontFamily: 'ui-sans-serif, system-ui, sans-serif' }}>
            <h1 style={{ fontSize: '1.5rem', fontWeight: 600 }}>Admin</h1>

            <section style={{ marginTop: '1.5rem', padding: '1.25rem', border: '1px solid #e5e5e5', borderRadius: 8 }}>
                <p style={{ margin: 0 }}>
                    🔐 You are here because the page&apos;s own check found one of <code>{ADMIN_ROLES.join(', ')}</code>
                    {' '}(your role: <code>{role}</code>).
                </p>
            </section>

            <section style={{ marginTop: '1rem', padding: '1.25rem', border: '1px solid #e5e5e5', borderRadius: 8 }}>
                <p style={{ margin: 0 }}>
                    <Link href="/admin/terminal">Let a terminal in</Link> — where <code>spfn ops token issue</code> sends
                    you to let the CLI issue, list and revoke ops tokens as you.
                </p>
            </section>

            <p style={{ marginTop: '1.5rem', color: '#666' }}>
                <Link href="/dashboard">← Dashboard</Link>
            </p>
        </main>
    );
}
