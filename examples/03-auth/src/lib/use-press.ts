'use client';

import { useState } from 'react';

/**
 * One press at a time. `press(call)` marks the control pressed until `call` has
 * answered; the control renders disabled meanwhile, so it takes no second press —
 * a second issue, say, would replace the first link and could leave a dead code shown.
 */
export function usePress(): [pressed: boolean, press: (call: () => Promise<void>) => Promise<void>]
{
    const [pressed, setPressed] = useState(false);

    async function press(call: () => Promise<void>)
    {
        setPressed(true);
        await call().finally(() => setPressed(false));
    }

    return [pressed, press];
}
