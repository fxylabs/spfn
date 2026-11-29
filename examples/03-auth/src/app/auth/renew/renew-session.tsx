'use client';

import { useState } from 'react';
import { authApi } from '@spfn/auth';
import { renewSession } from '@spfn/auth/client';

export function RenewSession({ returnTo }: { returnTo: string })
{
    const [problem, setProblem] = useState<string | null>(null);

    async function renew()
    {
        const result = await renewSession(authApi);

        if (result.ok)
        {
            window.location.assign(returnTo);

            return;
        }

        setProblem('Your passkey did not confirm it is you. Try again, or sign in again.');
    }

    return (
        <>
            <button onClick={renew} style={{ marginTop: '1rem', padding: '0.6rem 0.75rem', fontWeight: 600 }}>Confirm it&apos;s you</button>
            {problem && <p style={{ color: '#dc2626' }}>{problem}</p>}
        </>
    );
}
