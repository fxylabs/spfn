'use client';

import { useRef, useState } from 'react';
import { authApi } from '@spfn/auth';
import { provePasskey } from '@spfn/auth/client';
import {
    DeviceLinkAlreadyHandledError,
    DeviceLinkExpiredError,
    DeviceLinkNotFoundError,
    DeviceLinkNotRedeemedError,
    DeviceLinkWrongMatchError,
    PasskeyProofRequiredError,
    StepUpRequiredError,
} from '@spfn/auth/errors';
import { StepUpPrompt } from '@/app/components/step-up-prompt';
import { usePress } from '@/lib/use-press';
import { isSessionRefusal, type LinkView, type View, TerminalLinkView } from './terminal-link-view';

/** How long one status read may wait on the server for the link to move. */
const LONG_POLL_MILLIS = 20_000;

/**
 * The least time from one long poll to the next. A held poll has already waited it; one
 * the server answered at once — three waiters already on the link, or a wait configured
 * to zero — waits out the rest before asking again, so the page does not run into the
 * rate limiter. The server's own poll interval (`deviceAuth.intervalMs`) by default.
 */
const POLL_GAP_MILLIS = 5_000;

const SAID = {
    cancelled: 'Cancelled. Nothing was let in.',
    cancelledApproved: 'Cancelled before the terminal took its key. Nothing was let in.',
    wrongNumber: "That is not your terminal's number. Nothing was let in.",
    refused: 'Refused.',
    ranOut: 'The code ran out, or a newer one replaced it. Nothing was let in.',
    tooOld: 'This server is too old to let a terminal in: it issued an ordinary link, which is not shown.',
    failed: 'That did not go through. Nothing changed. Try again.',
};

type Retry = () => Promise<void>;

interface TerminalLinkProps
{
    maxKeyLifetimeMillis: number;
    /** The account is bound to a passkey: its terminal lists and revokes, and does not issue. */
    bound: boolean;
}

/**
 * The terminal link page's controls. The link is issued on **Let a terminal in** and
 * never on load, then followed by long-polling `status` while it waits on the terminal.
 * Each refusal is told apart by its class from `@spfn/auth/errors`; anything else is a
 * failure, said as one, with the same control offered again.
 */
export function TerminalLink({ maxKeyLifetimeMillis, bound: boundAtLoad }: TerminalLinkProps)
{
    const [view, setView] = useState<View>({ state: 'none', note: null });
    const [bound, setBound] = useState(boundAtLoad);
    const [stepUpFor, setStepUpFor] = useState<Retry | null>(null);
    const [proofAsked, setProofAsked] = useState(false);
    const [problem, setProblem] = useState<{ text: string; retry?: Retry } | null>(null);
    const [pressed, press] = usePress();
    // Each long poll is numbered; an answer that is no longer the latest is dropped
    const poll = useRef(0);

    function show(note: string | null)
    {
        poll.current++;
        setView({ state: 'none', note });
    }

    async function follow(linkId: string, wait: boolean)
    {
        const mine = ++poll.current;
        const askedAt = Date.now();
        // A poll that asked to wait is followed by the next one no sooner than the gap; a plain read at once
        const again = () => setTimeout(
            () => poll.current === mine && void follow(linkId, true),
            wait ? POLL_GAP_MILLIS - (Date.now() - askedAt) : 0,
        );

        await authApi.getDeviceLinkStatus.call({ body: wait ? { linkId, waitMillis: LONG_POLL_MILLIS } : { linkId } }).then(
            link => poll.current === mine && followed(linkId, link, again),
            (error: unknown) => poll.current === mine && !refusedOn(linkId, error) && failed(() => follow(linkId, false)),
        );
    }

    /** `again`: the next long poll, once the link is seen still waiting on the terminal. */
    function followed(linkId: string, link: LinkView, again: () => void)
    {
        if (link.status === 'redeemed')
        {
            setView({ state: 'redeemed', linkId, link });
        }
        else if (link.status === 'consumed')
        {
            setView({ state: 'consumed', link });
        }
        else if (link.status === 'denied' || link.status === 'expired')
        {
            show(link.status === 'denied' ? SAID.refused : SAID.ranOut);
        }
        else
        {
            // issued or approved: the link waits on the terminal
            setView(current => link.status === 'approved' ? { state: 'approved', linkId, link } : current);
            again();
        }
    }

    /** The refusals every call on a link may answer. False for anything else, which is no answer about the link. */
    function refusedOn(linkId: string, error: unknown): boolean
    {
        if (isSessionRefusal(error))
        {
            window.location.reload();   // the page's own check sends the visitor to sign in, or to renew
        }
        else if (error instanceof DeviceLinkExpiredError)
        {
            show(SAID.ranOut);
        }
        else if (error instanceof DeviceLinkNotFoundError)
        {
            show(null);   // not this browser's key's link: it signed in again since issuing
        }
        else if (error instanceof DeviceLinkAlreadyHandledError || error instanceof DeviceLinkNotRedeemedError)
        {
            void follow(linkId, false);   // the link moved without this press
        }
        else
        {
            return false;
        }

        return true;
    }

    /** A network failure, a timeout, a rate limit, a busy account, a 5xx: said, and the same control offered again. */
    function failed(retry?: Retry)
    {
        setProblem({ text: SAID.failed, retry: retry && (async () =>
        {
            setProblem(null);
            await retry();
        }) });
    }

    async function issue(passkeyResponse?: unknown)
    {
        setProblem(null);
        await authApi.issueDeviceLink.call({ body: { reach: 'opsTokens', passkeyResponse } }).then(
            link =>
            {
                // Without the echo the server issued an ordinary link: no code is shown
                if (link.reach !== 'opsTokens')
                {
                    show(SAID.tooOld);

                    return;
                }

                setView({ state: 'issued', linkId: link.linkId, userCode: link.userCode, expiresAtMillis: link.expiresAtMillis });
                void follow(link.linkId, true);
            },
            (error: unknown) => refusedIssue(error),
        );
    }

    function refusedIssue(error: unknown)
    {
        if (error instanceof StepUpRequiredError)
        {
            setStepUpFor(() => () => issue());
        }
        else if (error instanceof PasskeyProofRequiredError)
        {
            setBound(true);   // binding was turned on since the page loaded
            setProofAsked(true);
        }
        else if (isSessionRefusal(error))
        {
            window.location.reload();
        }
        else
        {
            failed();
        }
    }

    /** Asked only on PASSKEY_PROOF_REQUIRED: a proof made before a passkey step-up would no longer verify. */
    async function proveAndIssue()
    {
        const proof = await provePasskey(authApi, 'linkIssue').catch(() => null);

        if (!proof?.ok)
        {
            setProblem({ text: 'Your passkey did not confirm it is you. Try again.' });

            return;
        }

        setProofAsked(false);
        await issue(proof.passkeyResponse);
    }

    async function confirm(linkId: string, choice: number)
    {
        setProblem(null);
        await authApi.confirmDeviceLink.call({ body: { linkId, choice } }).then(
            link =>
            {
                setView({ state: 'approved', linkId, link });
                void follow(linkId, true);
            },
            (error: unknown) =>
            {
                if (error instanceof StepUpRequiredError)
                {
                    setStepUpFor(() => () => confirm(linkId, choice));   // the same number again
                }
                else if (error instanceof DeviceLinkWrongMatchError)
                {
                    show(SAID.wrongNumber);
                }
                else if (!refusedOn(linkId, error))
                {
                    failed();
                }
            },
        );
    }

    async function deny(linkId: string)
    {
        setProblem(null);
        await authApi.denyDeviceLink.call({ body: { linkId } }).then(
            () => show(SAID.refused),
            (error: unknown) => refusedOn(linkId, error) || failed(),
        );
    }

    async function cancel(current: Extract<View, { state: 'issued' | 'approved' }>)
    {
        // The long poll this cancel wakes answers "ran out": not what this page just did
        const resume = ++poll.current;

        setProblem(null);
        await authApi.cancelDeviceLink.call({ body: { linkId: current.linkId } }).then(
            () => show(current.state === 'approved' ? SAID.cancelledApproved : SAID.cancelled),
            (error: unknown) =>
            {
                if (current.state === 'approved' && error instanceof DeviceLinkAlreadyHandledError)
                {
                    setView({ state: 'consumed', link: current.link });   // the terminal took the key first
                }
                else if (poll.current === resume && !refusedOn(current.linkId, error))
                {
                    failed();
                    void follow(current.linkId, true);   // the link is still live: keep following it
                }
            },
        );
    }

    if (stepUpFor)
    {
        return (
            <StepUpPrompt
                onProved={() => press(async () =>
                {
                    setStepUpFor(null);
                    await stepUpFor();   // the call sent again is one press, as the first was
                })}
                onCancel={() => setStepUpFor(null)}
            />
        );
    }

    return (
        <TerminalLinkView
            view={view}
            bound={bound}
            maxKeyLifetimeMillis={maxKeyLifetimeMillis}
            problem={problem}
            proofAsked={proofAsked}
            pressed={pressed}
            controls={{
                issue: () => press(() => issue()),
                proveAndIssue: () => press(proveAndIssue),
                confirm: (linkId, choice) => press(() => confirm(linkId, choice)),
                deny,
                cancel,
            }}
        />
    );
}
