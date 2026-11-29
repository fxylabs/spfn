'use client';

import { useState } from 'react';
import { authApi } from '@spfn/auth';
import { stepUpWithPasskey } from '@spfn/auth/client';
import {
    MfaAlreadyEnrolledError,
    MfaNotEnrolledError,
    MfaVerificationFailedError,
    SecondFactorLockedError,
    StepUpRequiredError,
} from '@spfn/auth/errors';
import { asSubmit, usePress } from '@/lib/use-press';

type Retry = () => Promise<void>;

interface TotpEnrolmentProps
{
    returnPath: string;
    /** Where **Not now** leads, offered only before enrolment starts; null when there is no going on without it. */
    notNowPath: string | null;
}

/**
 * TOTP enrolment: a secret to add to an authenticator app, its first code, then the
 * recovery codes, shown this once. Only after the visitor says they are written down
 * does the page go on to `returnPath`.
 */
export function TotpEnrolment({ returnPath, notNowPath }: TotpEnrolmentProps)
{
    const [pending, setPending] = useState<{ secret: string; otpauthUri: string } | null>(null);
    const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
    const [alreadyOn, setAlreadyOn] = useState(false);
    const [stepUpFor, setStepUpFor] = useState<Retry | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [pressed, press] = usePress();

    function refused(error: unknown, retry: Retry)
    {
        if (error instanceof StepUpRequiredError)
        {
            setStepUpFor(() => retry);   // a step-up, then the same call again
        }
        else if (error instanceof MfaAlreadyEnrolledError)
        {
            setAlreadyOn(true);
        }
        else if (error instanceof MfaNotEnrolledError)
        {
            setPending(null);   // back to the start button: enrol again
            setProblem('This set-up was ended on another device or by a password change. Start again.');
        }
        else
        {
            setProblem(error instanceof MfaVerificationFailedError ? 'That code did not verify. Try the next one.'
                : error instanceof SecondFactorLockedError ? 'Too many wrong codes. Try again later.'
                    : 'Something went wrong. Try again.');
        }
    }

    async function start()
    {
        setProblem(null);
        await authApi.mfaTotpEnroll.call({ body: {} }).then(setPending, (error: unknown) => refused(error, start));
    }

    async function confirm(code: string)
    {
        setProblem(null);
        await authApi.mfaTotpConfirm.call({ body: { code } }).then(
            confirmed => setRecoveryCodes(confirmed.recoveryCodes),
            (error: unknown) => refused(error, () => confirm(code)),
        );
    }

    async function stepUp(retry: Retry)
    {
        const proved = await stepUpWithPasskey(authApi).then(result => result.ok, () => false);

        if (!proved)
        {
            setProblem('Your passkey did not confirm it is you. Try again.');

            return;
        }

        setStepUpFor(null);
        await retry();
    }

    if (recoveryCodes)
    {
        return <RecoveryCodes codes={recoveryCodes} returnPath={returnPath} />;
    }

    if (alreadyOn)
    {
        return <p>Your authenticator app is already on. <a href={returnPath}>Continue</a></p>;
    }

    if (stepUpFor)
    {
        return (
            <>
                <p>Confirm it is you with your passkey first.</p>
                {problem && <p style={{ color: '#dc2626' }}>{problem}</p>}
                <button disabled={pressed} onClick={() => press(() => stepUp(stepUpFor))}>Confirm with your passkey</button>
            </>
        );
    }

    if (!pending)
    {
        return (
            <>
                {problem && <p style={{ color: '#dc2626' }}>{problem}</p>}
                <button disabled={pressed} onClick={() => press(start)} style={{ padding: '0.6rem 0.75rem', fontWeight: 600 }}>Set up an authenticator app</button>
                {notNowPath && <p style={{ color: '#666' }}><a href={notNowPath}>Not now</a></p>}
            </>
        );
    }

    return (
        <form onSubmit={asSubmit(form => press(() => confirm(String(form.get('code')))))} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            {/* No QR code library: the otpauth: link opens an authenticator app on this device, and the key is typed elsewhere */}
            <p style={{ margin: 0 }}><a href={pending.otpauthUri}>Open in an authenticator app</a></p>
            <p style={{ margin: 0 }}>Or type this key: <code style={{ wordBreak: 'break-all' }}>{pending.secret}</code></p>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', fontSize: '0.875rem' }}>
                The code it shows
                <input name="code" inputMode="numeric" autoComplete="one-time-code" style={{ padding: '0.5rem 0.75rem' }} />
            </label>
            {problem && <p style={{ margin: 0, color: '#dc2626' }}>{problem}</p>}
            <button disabled={pressed} style={{ padding: '0.6rem 0.75rem', fontWeight: 600 }}>Turn it on</button>
        </form>
    );
}

// Shown once; the visitor goes on only after saying they are written down
function RecoveryCodes({ codes, returnPath }: { codes: string[]; returnPath: string })
{
    return (
        <>
            <p>Your authenticator app is on.</p>
            {codes.length > 0 && <p>Write these recovery codes down. Each signs you in once without the app; they are not shown again.</p>}
            <ol style={{ fontFamily: 'ui-monospace, monospace' }}>{codes.map(code => <li key={code}>{code}</li>)}</ol>
            <button onClick={() => window.location.assign(returnPath)} style={{ padding: '0.6rem 0.75rem', fontWeight: 600 }}>
                {codes.length > 0 ? 'I have written them down' : 'Continue'}
            </button>
        </>
    );
}
