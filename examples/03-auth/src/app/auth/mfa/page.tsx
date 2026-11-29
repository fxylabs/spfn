import { redirect } from 'next/navigation';
import { getSession } from '@spfn/auth/nextjs/server';
import { returnPathOf } from '@/lib/protect-page';
import { MfaForm } from './mfa-form';

export const dynamic = 'force-dynamic';

interface MfaPageProps
{
    searchParams: Promise<{ returnUrl?: string | string[] }>;
}

/**
 * /auth/mfa — the sign-in's second step, for an account with a second factor on a
 * device it has not seen. The password sign-in sends the browser here with
 * `?challenge=` and `?returnUrl=`; both OAuth flows land here too, because this is
 * `SPFN_AUTH_MFA_CONFIRM_PATH`'s default and nothing has to be set.
 */
export default async function MfaPage({ searchParams }: MfaPageProps)
{
    const { returnUrl } = await searchParams;

    // Already signed in: nothing to confirm
    if (await getSession())
    {
        redirect(returnPathOf(returnUrl, '/'));
    }

    return (
        <main style={{ maxWidth: 420, margin: '0 auto', padding: '5rem 1.5rem', fontFamily: 'ui-sans-serif, system-ui, sans-serif' }}>
            <h1 style={{ fontSize: '1.5rem', fontWeight: 600 }}>Confirm it is you</h1>
            <section style={{ marginTop: '1.5rem', padding: '1.25rem', border: '1px solid #e5e5e5', borderRadius: 8 }}>
                <MfaForm />
            </section>
        </main>
    );
}
