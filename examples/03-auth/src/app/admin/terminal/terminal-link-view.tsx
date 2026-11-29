'use client';

import { useEffect, useState } from 'react';
import { authApi } from '@spfn/auth';
import {
    AccountDisabledError,
    AccountNotFoundError,
    AccountPendingDeletionError,
    KeyExpiredError,
    KeyRevokedError,
    SessionContextChangedError,
    SessionRenewalRequiredError,
} from '@spfn/auth/errors';
import { asSubmit } from '@/lib/use-press';

export type LinkView = Awaited<ReturnType<typeof authApi.getDeviceLinkStatus.call>>;

/** The page's state: no link yet (with what became of the last one), or the link's own status. */
export type View =
    | { state: 'none'; note: string | null }
    | { state: 'issued'; linkId: string; userCode: string; expiresAtMillis: number }
    | { state: 'redeemed'; linkId: string; link: LinkView }
    | { state: 'approved'; linkId: string; link: LinkView }
    | { state: 'consumed'; link: LinkView };

interface Controls
{
    issue: () => Promise<void>;
    proveAndIssue: () => Promise<void>;
    confirm: (linkId: string, choice: number) => Promise<void>;
    deny: (linkId: string) => Promise<void>;
    cancel: (current: Extract<View, { state: 'issued' | 'approved' }>) => Promise<void>;
}

interface TerminalLinkViewProps
{
    view: View;
    bound: boolean;
    maxKeyLifetimeMillis: number;
    problem: { text: string; retry?: () => Promise<void> } | null;
    proofAsked: boolean;
    /** A press of Let a terminal in, Let it in or Confirm with your passkey is waiting on its answer: drawn disabled. */
    pressed: boolean;
    controls: Controls;
}

/**
 * A refusal about the session, not the link: the key-refused family, on which the proxy
 * has cleared the session cookies, and a bound key that ran out, which the proxy answers
 * `SessionRenewalRequiredError` with the cookies kept. Either way the page reloads, and
 * its own check sends the visitor on — to sign in, or to renew.
 */
export function isSessionRefusal(error: unknown): boolean
{
    return error instanceof SessionRenewalRequiredError
        || error instanceof KeyRevokedError
        || error instanceof AccountNotFoundError
        || error instanceof AccountDisabledError
        || error instanceof AccountPendingDeletionError
        || error instanceof KeyExpiredError
        || error instanceof SessionContextChangedError;
}

/** Each state, its words and its controls, as the README's table of the terminal link page lays them out. */
export function TerminalLinkView({ view, bound, maxKeyLifetimeMillis, problem, proofAsked, pressed, controls }: TerminalLinkViewProps)
{
    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            <StateView view={view} bound={bound} maxKeyLifetimeMillis={maxKeyLifetimeMillis} pressed={pressed} controls={controls} />
            {proofAsked && (
                <p style={{ margin: 0 }}>
                    Your account is bound to a passkey: confirm with it to let a terminal in.{' '}
                    <button disabled={pressed} onClick={controls.proveAndIssue}>Confirm with your passkey</button>
                </p>
            )}
            {problem && (
                <p style={{ margin: 0, color: '#dc2626' }}>
                    {problem.text} {problem.retry && <button onClick={problem.retry}>Check again</button>}
                </p>
            )}
        </div>
    );
}

function StateView({ view, bound, maxKeyLifetimeMillis, pressed, controls }: Omit<TerminalLinkViewProps, 'problem' | 'proofAsked'>)
{
    switch (view.state)
    {
        case 'none':
            return (
                <>
                    {view.note && <p style={{ margin: 0, fontWeight: 600 }}>{view.note}</p>}
                    <p style={{ margin: 0 }}>
                        {bound
                            ? <>Let a terminal — the <code>spfn</code> CLI — in to list and revoke ops tokens as you, for at most {durationOf(maxKeyLifetimeMillis)}. It cannot issue them: issue tokens from a browser that holds your passkey.</>
                            : <>Let a terminal — the <code>spfn</code> CLI — in to issue, list and revoke ops tokens as you, for at most {durationOf(maxKeyLifetimeMillis)}.</>}
                    </p>
                    <LetInButton disabled={pressed} onClick={controls.issue} />
                </>
            );
        case 'issued':
            return (
                <>
                    <p style={{ margin: 0, fontSize: '2.5rem', fontFamily: 'ui-monospace, monospace', letterSpacing: '0.1em' }}>{view.userCode}</p>
                    <p style={{ margin: 0, color: '#666' }}>Runs out in <Countdown until={view.expiresAtMillis} />.</p>
                    <p style={{ margin: 0 }}>Type it into your terminal. Never read this code to anyone — nobody, support included, needs it.</p>
                    <button onClick={() => controls.cancel(view)}>Cancel</button>
                </>
            );
        case 'redeemed':
            return <RedeemedView linkId={view.linkId} link={view.link} pressed={pressed} controls={controls} />;
        case 'approved':
            return (
                <>
                    <p style={{ margin: 0 }}>
                        The terminal is in for at most {durationOf(view.link.keyLifetimeMillis)}, and every token it issues is listed and announced.
                    </p>
                    <button onClick={() => controls.cancel(view)}>Cancel</button>
                </>
            );
        case 'consumed':
            return (
                <>
                    <p style={{ margin: 0 }}>
                        The terminal has its key. It may {bound ? 'list and revoke' : 'issue, list and revoke'} ops tokens as you for at most{' '}
                        {durationOf(view.link.keyLifetimeMillis)} from now, and signs out when its command ends.
                        {bound && ' It cannot issue them: issue tokens from a browser that holds your passkey.'}
                    </p>
                    <SignTerminalOut fingerprintPrefix={view.link.fingerprintPrefix} />
                    <LetInButton disabled={pressed} onClick={controls.issue} />
                </>
            );
    }
}

function RedeemedView({ linkId, link, pressed, controls }: { linkId: string; link: LinkView; pressed: boolean; controls: Controls })
{
    return (
        <form onSubmit={asSubmit(form => controls.confirm(linkId, Number(form.get('choice'))))} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            <p style={{ margin: 0 }}>A terminal used the code:</p>
            <ul style={{ margin: 0 }}>
                <li>{link.deviceName ?? 'unnamed device'}{link.platform && ` (${link.platform})`}</li>
                <li>key <code>{link.fingerprintPrefix}</code></li>
                {link.redeemedAtMillis && <li>at {new Date(link.redeemedAtMillis).toLocaleTimeString()}</li>}
            </ul>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                Type only the number your own terminal shows; never one someone tells you. If your terminal shows an error and no number, press Refuse.
                <input name="choice" inputMode="numeric" pattern="[0-9]{2}" maxLength={2} autoComplete="off" required style={{ width: '4rem', fontSize: '1.5rem', padding: '0.25rem 0.5rem' }} />
            </label>
            <div style={{ display: 'flex', gap: '0.75rem' }}>
                <button disabled={pressed} style={{ fontWeight: 600 }}>Let it in</button>
                <button type="button" onClick={() => controls.deny(linkId)}>Refuse</button>
            </div>
        </form>
    );
}

function LetInButton({ disabled, onClick }: { disabled: boolean; onClick: () => Promise<void> })
{
    return <button disabled={disabled} onClick={onClick} style={{ padding: '0.6rem 0.75rem', fontWeight: 600 }}>Let a terminal in</button>;
}

/**
 * Cuts a terminal off before its key runs out: the account's key held to ops tokens with
 * the fingerprint shown when the terminal used the code, signed out.
 */
function SignTerminalOut({ fingerprintPrefix }: { fingerprintPrefix?: string })
{
    const [said, setSaid] = useState<string | null>(null);

    async function signOut()
    {
        const { keys } = await authApi.listKeys.call({ body: {} });
        const key = keys.find(candidate => candidate.reach === 'opsTokens' && candidate.fingerprintPrefix === fingerprintPrefix);

        if (!key)
        {
            setSaid('That terminal is already signed out.');

            return;
        }

        await authApi.revokeKey.call({ body: { keyId: key.keyId } });
        setSaid('That terminal is signed out.');
    }

    if (said)
    {
        return <p style={{ margin: 0 }}>{said}</p>;
    }

    return <button onClick={() => signOut().catch(() => setSaid('Signing it out did not go through. Reload and try again.'))}>Sign that terminal out now</button>;
}

function Countdown({ until }: { until: number })
{
    const [now, setNow] = useState(() => Date.now());

    useEffect(() =>
    {
        const timer = setInterval(() => setNow(Date.now()), 1000);

        return () => clearInterval(timer);
    }, []);

    const seconds = Math.max(0, Math.round((until - now) / 1000));

    return <>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</>;
}

/** `600000` → "10 minutes"; a window shortened below a minute reads in seconds. */
function durationOf(millis: number | undefined): string
{
    const seconds = Math.round((millis ?? 0) / 1000);

    if (seconds < 60)
    {
        return `${seconds} seconds`;
    }

    const minutes = Math.round(seconds / 60);

    return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}
