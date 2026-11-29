'use client';

import { useState } from 'react';
import { authApi } from '@spfn/auth';
import { renewSession } from '@spfn/auth/client';
import { SessionRenewalRefusedError } from '@spfn/auth/errors';

type Renewal = Awaited<ReturnType<typeof renewSession>>;

/**
 * The renewal's button. `renewSession` answers the ceremony's outcome as a result and
 * rejects on the server's refusal: `SessionRenewalRefusedError` — the key is past its
 * grace, or was revoked — ends this session, and the visitor signs in again with the
 * return path carried along.
 */
export function RenewSession({ returnTo }: { returnTo: string })
{
    const [problem, setProblem] = useState<string | null>(null);

    async function renew()
    {
        setProblem(null);
        await renewSession(authApi).then(renewed, (error: unknown) =>
        {
            if (error instanceof SessionRenewalRefusedError)
            {
                window.location.assign(`/login?${new URLSearchParams({ returnUrl: returnTo })}`);
            }
            else
            {
                setProblem('Something went wrong. Try again.');
            }
        });
    }

    function renewed(result: Renewal)
    {
        if (result.ok)
        {
            window.location.assign(returnTo);
        }
        else
        {
            setProblem(problemOf(result.reason));
        }
    }

    return (
        <>
            <button onClick={renew} style={{ marginTop: '1rem', padding: '0.6rem 0.75rem', fontWeight: 600 }}>Confirm it&apos;s you</button>
            {problem && <p style={{ color: '#dc2626' }}>{problem}</p>}
        </>
    );
}

function problemOf(reason: Extract<Renewal, { ok: false }>['reason']): string
{
    switch (reason)
    {
        case 'busy':
            return 'Your account was busy with another change, and nothing was renewed. Try again.';
        case 'unsupported':
            return 'This browser cannot use a passkey. Sign in again on this device, or renew from a browser that can.';
        default:
            return 'Your passkey did not confirm it is you. Try again, or sign in again.';
    }
}
