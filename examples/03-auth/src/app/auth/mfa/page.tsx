import { redirect } from 'next/navigation';
import { protectPage, returnPathOf } from '@/lib/protect-page';
import { MfaForm } from './mfa-form';

export const dynamic = 'force-dynamic';

interface MfaPageProps
{
    searchParams: Promise<{ challenge?: string | string[]; returnUrl?: string | string[] }>;
}

/**
 * /auth/mfa — the sign-in's second step, for an account with a second factor on a
 * device it has not seen. The password sign-in sends the browser here with
 * `?challenge=` and `?returnUrl=`; both OAuth flows land here too, because this is
 * `SPFN_AUTH_MFA_CONFIRM_PATH`'s default and nothing has to be set.
 *
 * A challenge says a sign-in is under way, and the form is shown whatever cookie the
 * browser still holds: `getSession()` is no live check, and a cookie whose key was
 * ended elsewhere would send the visitor to the return path, from there to sign in,
 * and back here, round again. Without a challenge there is nothing to confirm, and
 * the live read decides: a signed-in visitor goes on to the return path, any other
 * where the return path's own check would send them — to sign in, with that path.
 */
export default async function MfaPage({ searchParams }: MfaPageProps)
{
    const { challenge, returnUrl } = await searchParams;

    if (!challenge)
    {
        const returnPath = returnPathOf(returnUrl, '/');

        await protectPage(returnPath);
        redirect(returnPath);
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
