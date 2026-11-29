'use client';

import { useState } from 'react';
import { authApi } from '@spfn/auth';
import { stepUpWithPasskey } from '@spfn/auth/client';
import { MfaVerificationFailedError, SecondFactorLockedError } from '@spfn/auth/errors';
import { asSubmit, usePress } from '@/lib/use-press';

interface StepUpPromptProps
{
    /** What asked for the step-up: it is sent again once this device has proved its second factor. */
    onProved: () => Promise<void>;
    onCancel: () => void;
}

/**
 * The step-up, for a call that answered 403 `STEP_UP_REQUIRED`: this device proves the
 * account's second factor again (`mfa/step-up`), and its window reopens for
 * `SPFN_AUTH_MFA_STEP_UP_MINUTES`. A code from the authenticator app, a recovery code,
 * or a passkey marked as the second factor — the passkey only from a press, since some
 * browsers run the ceremony from nothing else.
 */
export function StepUpPrompt({ onProved, onCancel }: StepUpPromptProps)
{
    const [useRecoveryCode, setUseRecoveryCode] = useState(false);
    const [pending, press] = usePress();
    const [problem, setProblem] = useState<string | null>(null);

    async function prove(form: FormData)
    {
        const value = String(form.get('code'));

        setProblem(null);
        const proved = await authApi.mfaStepUp.call({ body: useRecoveryCode ? { recoveryCode: value } : { code: value } })
            .then(() => true, (error: unknown) => said(problemOf(error)));
        await settle(proved);
    }

    async function proveWithPasskey()
    {
        setProblem(null);
        const proved = await stepUpWithPasskey(authApi).then(
            result => result.ok || said(result.reason === 'busy'
                ? 'Your account was busy with another change. Try again.'
                : 'Your passkey did not confirm it is you. Try again, or use a code.'),
            (error: unknown) => said(problemOf(error)),
        );
        await settle(proved);
    }

    function said(text: string): false
    {
        setProblem(text);

        return false;
    }

    /** Still inside the press: the call sent again once proved takes no second one. */
    async function settle(proved: boolean)
    {
        if (proved)
        {
            await onProved();
        }
    }

    return (
        <form onSubmit={asSubmit(form => press(() => prove(form)))} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            <p style={{ margin: 0 }}>Confirm it is you first: your second factor was last proved on this device too long ago.</p>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', fontSize: '0.875rem' }}>
                {useRecoveryCode ? 'A recovery code (xxxxx-xxxxx)' : 'The code your authenticator app shows'}
                <input
                    key={String(useRecoveryCode)}
                    name="code"
                    inputMode={useRecoveryCode ? 'text' : 'numeric'}
                    autoComplete="one-time-code"
                    style={{ padding: '0.5rem 0.75rem' }}
                />
            </label>
            {problem && <p style={{ margin: 0, color: '#dc2626' }}>{problem}</p>}
            <button disabled={pending} style={{ padding: '0.6rem 0.75rem', fontWeight: 600 }}>Confirm</button>
            <button type="button" disabled={pending} onClick={() => setUseRecoveryCode(!useRecoveryCode)}>
                {useRecoveryCode ? 'Use the authenticator app' : 'Use a recovery code'}
            </button>
            <button type="button" disabled={pending} onClick={() => press(proveWithPasskey)}>Use a passkey</button>
            <button type="button" disabled={pending} onClick={onCancel}>Back</button>
        </form>
    );
}

function problemOf(error: unknown): string
{
    if (error instanceof MfaVerificationFailedError)
    {
        return 'That did not verify. Try the next code.';
    }

    if (error instanceof SecondFactorLockedError)
    {
        return error.retryAfter
            ? `Too many wrong proofs. Try again in ${Math.ceil(error.retryAfter / 60)} min.`
            : 'Too many wrong proofs. Try again later.';
    }

    return 'Something went wrong. Try again.';
}
