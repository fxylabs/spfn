'use client';

import { useState } from 'react';
import { useMfaConfirm } from '@spfn/auth/nextjs/client';

/**
 * The confirm page's form. `useMfaConfirm` reads `?challenge=` and `?returnUrl=`,
 * sends a page without a challenge to sign in, and once the proof is verified does a
 * full navigation to the return path, so the server reads the session the proxy has
 * just sealed.
 */
export function MfaForm()
{
    const mfa = useMfaConfirm({ signInPath: '/login' });
    const [code, setCode] = useState('');
    const [useRecoveryCode, setUseRecoveryCode] = useState(false);

    function submit(event: React.FormEvent)
    {
        event.preventDefault();

        if (useRecoveryCode)
        {
            mfa.submitRecoveryCode(code);
        }
        else
        {
            mfa.submitCode(code);
        }
    }

    return (
        <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', fontSize: '0.875rem' }}>
                {useRecoveryCode ? 'A recovery code (xxxxx-xxxxx)' : 'The code your authenticator app shows'}
                <input
                    value={code}
                    onChange={(event) => setCode(event.target.value)}
                    autoComplete="one-time-code"
                    inputMode={useRecoveryCode ? 'text' : 'numeric'}
                    style={{ padding: '0.5rem 0.75rem', border: '1px solid #d4d4d4', borderRadius: 6 }}
                />
            </label>
            {mfa.state === 'wrong' && <p style={{ margin: 0, color: '#dc2626' }}>That code did not verify. Check your authenticator.</p>}
            {mfa.state === 'expired' && <p style={{ margin: 0, color: '#dc2626' }}>That sign-in expired. <a href="/login">Sign in again</a>.</p>}
            {mfa.state === 'failed' && <p style={{ margin: 0, color: '#dc2626' }}>Something went wrong. Try again.</p>}
            <button disabled={mfa.state === 'submitting'} style={{ padding: '0.6rem 0.75rem', fontWeight: 600 }}>Continue</button>
            <button type="button" onClick={() => setUseRecoveryCode(!useRecoveryCode)} style={{ padding: '0.5rem 0.75rem' }}>
                {useRecoveryCode ? 'Use the authenticator app' : 'Use a recovery code'}
            </button>
            {mfa.isPasskeySupported && <button type="button" onClick={mfa.tryPasskey} style={{ padding: '0.5rem 0.75rem' }}>Use a passkey</button>}
        </form>
    );
}
