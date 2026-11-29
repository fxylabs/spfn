'use client';

import { type FormEvent, useRef, useState } from 'react';

/**
 * One press at a time. `press(call)` refuses a press while an earlier one's `call`
 * has not answered — a second issue, say, would replace the first link and could
 * leave a dead code shown; a second confirm would spend a second proof.
 *
 * The refusal reads a ref, set in the same event as the press that took it, so it
 * holds before anything is drawn: the next click or submit is a later event and
 * finds it set. `pressed` is the visible half, for rendering the control disabled.
 */
export function usePress(): [pressed: boolean, press: (call: () => Promise<void>) => Promise<void>]
{
    const [pressed, setPressed] = useState(false);
    const pressing = useRef(false);

    async function press(call: () => Promise<void>)
    {
        if (pressing.current)
        {
            return;
        }

        pressing.current = true;
        setPressed(true);
        await call().finally(() =>
        {
            pressing.current = false;
            setPressed(false);
        });
    }

    return [pressed, press];
}

/**
 * A form's submit as a press: `call` is handed the form's fields in the submit event
 * itself. Not a form `action`, which React runs inside a transition — a `pressed`
 * set there is not drawn until the action has answered, so the control never looks
 * disabled while it waits.
 */
export function asSubmit(call: (form: FormData) => Promise<void>): (event: FormEvent<HTMLFormElement>) => void
{
    return (event) =>
    {
        event.preventDefault();
        void call(new FormData(event.currentTarget));
    };
}

/**
 * A full navigation that ends a press without answering it: the page is leaving, so
 * the press stays taken and the form takes no second submit while the next page loads.
 */
export function leaveFor(path: string): Promise<never>
{
    window.location.assign(path);

    return new Promise(() => undefined);
}
