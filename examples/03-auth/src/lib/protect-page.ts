/**
 * The check every protected page begins with.
 *
 * A page protects itself, not its layout: a layout is given no request path, so it
 * cannot say where to come back to, and it is not rendered again when the visitor
 * moves between the pages beneath it. Each page calls this with its own path, and a
 * visitor it cannot serve is sent to the page that resolves what stands in the way,
 * carrying that path along (`?returnUrl=`). See "How do I protect a page, and come
 * back to it after sign-in?" in the @spfn/auth README.
 *
 * What the page then needs — a role, a permission — it checks itself, and refuses
 * by rendering: a signed-in visitor is not sent to sign in again.
 */

import { redirect } from 'next/navigation';
import { getAuthSessionData, isSafeReturnPath } from '@spfn/auth/nextjs/server';

type Session = Exclude<Awaited<ReturnType<typeof getAuthSessionData>>, null | 'renewal-required'>;

interface ProtectOptions
{
    /**
     * True only on the security page, which is where a required password change and a
     * required second factor are resolved: it serves those sessions instead of sending
     * them to itself.
     */
    resolvesRequirements?: boolean;
}

/** The session the page may serve; every other visitor is redirected away. An outage throws. */
export async function protectPage(path: string, { resolvesRequirements = false }: ProtectOptions = {}): Promise<Session>
{
    const session = await getAuthSessionData();
    const back = `?returnUrl=${encodeURIComponent(path)}`;

    if (session === null)
    {
        redirect(`/login${back}`);
    }

    if (session === 'renewal-required')
    {
        redirect(`/auth/renew${back}`);
    }

    // Both lead to the security page, which takes the password first
    if (!resolvesRequirements && (session.passwordChangeRequired || session.secondFactorEnrolmentRequired))
    {
        redirect(`/account/security${back}`);
    }

    return session;
}

/** The return path a page was handed, or `fallback`. A repeated parameter arrives as an array, and is no return path. */
export function returnPathOf(returnUrl: string | string[] | undefined, fallback: string): string
{
    return typeof returnUrl === 'string' && isSafeReturnPath(returnUrl) ? returnUrl : fallback;
}
