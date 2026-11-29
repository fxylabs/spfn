import { returnPathOf } from '@/lib/protect-page';
import { RenewSession } from './renew-session';

export const dynamic = 'force-dynamic';

/**
 * /auth/renew — where a protected page sends a session bound to a passkey whose key
 * ran out (`SPFN_AUTH_SESSION_RENEW_PATH`'s default). A server component cannot run
 * the passkey ceremony, so this page's button does. The example turns no binding on,
 * so a visitor arrives here only once an app does.
 */
export default async function RenewPage({ searchParams }: { searchParams: Promise<{ returnUrl?: string | string[] }> })
{
    const { returnUrl } = await searchParams;

    return (
        <main style={{ maxWidth: 420, margin: '0 auto', padding: '5rem 1.5rem', fontFamily: 'ui-sans-serif, system-ui, sans-serif' }}>
            <h1 style={{ fontSize: '1.5rem', fontWeight: 600 }}>Your session is waiting on your passkey</h1>
            <RenewSession returnTo={returnPathOf(returnUrl, '/')} />
        </main>
    );
}
