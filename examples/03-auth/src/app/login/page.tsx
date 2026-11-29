import { LoginForm } from '@/app/components/login-form';
import { OAuthLoginButtons } from '@/app/components/oauth-login-buttons';
import { returnPathOf } from '@/lib/protect-page';

export const dynamic = 'force-dynamic';

interface LoginPageProps
{
    searchParams: Promise<{ returnUrl?: string | string[] }>;
}

/**
 * /login — email/password for seeded accounts (admins), OAuth for everyone else.
 * Email/password *registration* is not shown here: it requires the verification-code
 * flow (`/_auth/verify-code`), which needs a mail/SMS provider.
 *
 * A protected page sends a signed-out visitor here with `?returnUrl=` its own path;
 * both sign-ins carry it on. The page does not bounce a visitor whose cookie reads as
 * signed in: `getSession()` is no live check, and a cookie the backend has refused
 * would send that visitor back to the page that sent them here, and round again.
 */
export default async function LoginPage({ searchParams }: LoginPageProps)
{
    const returnPath = returnPathOf((await searchParams).returnUrl, '/dashboard');

    return (
        <main style={{ maxWidth: 420, margin: '0 auto', padding: '5rem 1.5rem', fontFamily: 'ui-sans-serif, system-ui, sans-serif' }}>
            <h1 style={{ fontSize: '1.5rem', fontWeight: 600 }}>Sign in</h1>

            <section style={{ marginTop: '1.5rem', padding: '1.25rem', border: '1px solid #e5e5e5', borderRadius: 8 }}>
                <LoginForm returnPath={returnPath} />
            </section>

            <section style={{ marginTop: '1rem', padding: '1.25rem', border: '1px solid #e5e5e5', borderRadius: 8 }}>
                <p style={{ margin: '0 0 0.75rem', color: '#666', fontSize: '0.875rem' }}>Or continue with a social account:</p>
                <OAuthLoginButtons returnPath={returnPath} />
            </section>
        </main>
    );
}
