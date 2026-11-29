import { authApi } from '@spfn/auth';
import { protectPage, returnPathOf } from '@/lib/protect-page';
import { PasswordForm } from './password-form';
import { TotpEnrolment } from './totp-enrolment';

export const dynamic = 'force-dynamic';

const SELF = '/account/security';

interface SecurityPageProps
{
    searchParams: Promise<{ returnUrl?: string | string[] }>;
}

/**
 * /account/security — where a protected page sends an account that must change its
 * password or enrol a second factor, with `?returnUrl=` its own path.
 *
 * The password comes first: a seeded administrator's session can do nothing else
 * until it is changed. The change comes back here, and the page then offers an
 * authenticator app, shows its recovery codes once, and goes on to the return path.
 */
export default async function SecurityPage({ searchParams }: SecurityPageProps)
{
    const returnPath = returnPathOf((await searchParams).returnUrl, SELF);
    // A visitor sent away comes back to where they were going, not to this page around it
    const session = await protectPage(returnPath, { resolvesRequirements: true });

    return (
        <main style={{ maxWidth: 520, margin: '0 auto', padding: '5rem 1.5rem', fontFamily: 'ui-sans-serif, system-ui, sans-serif' }}>
            <h1 style={{ fontSize: '1.5rem', fontWeight: 600 }}>Security</h1>
            <section style={{ marginTop: '1.5rem', padding: '1.25rem', border: '1px solid #e5e5e5', borderRadius: 8 }}>
                {session.passwordChangeRequired
                    ? <PasswordStep returnPath={`${SELF}?${new URLSearchParams({ returnUrl: returnPath })}`} />
                    : <SecondFactorStep returnPath={returnPath} mayWait={!session.secondFactorEnrolmentRequired} />}
            </section>
        </main>
    );
}

function PasswordStep({ returnPath }: { returnPath: string })
{
    return (
        <>
            <p style={{ marginTop: 0 }}>Choose a new password before anything else. This account was given its first one.</p>
            <PasswordForm returnPath={returnPath} />
        </>
    );
}

/** `mayWait`: the app does not require a second factor, so the visitor may go on without one. */
async function SecondFactorStep({ returnPath, mayWait }: { returnPath: string; mayWait: boolean })
{
    const status = await authApi.mfaStatus.call({});

    if (status.methods.includes('totp'))
    {
        return (
            <p style={{ margin: 0 }}>
                Your authenticator app is on. {status.recoveryCodesRemaining} recovery codes left.
                {returnPath !== SELF && <> <a href={returnPath}>Continue</a></>}
            </p>
        );
    }

    return (
        <>
            <p style={{ marginTop: 0 }}>Add an authenticator app: signing in on a new device, and letting a terminal in, will then ask for its code.</p>
            <TotpEnrolment returnPath={returnPath} />
            {mayWait && returnPath !== SELF && <p style={{ color: '#666' }}><a href={returnPath}>Not now</a></p>}
        </>
    );
}
