'use client';

import { authApi } from '@spfn/auth';
import { InvalidCredentialsError } from '@spfn/auth/errors';
import { useState } from 'react';

import { asSubmit, leaveFor, usePress } from '@/lib/use-press';

type LoginResult = Awaited<ReturnType<typeof authApi.login.call>>;

/**
 * Email + password login form.
 *
 * `authApi.login` goes through the RPC proxy, where the auth interceptor
 * (`@spfn/auth/nextjs/api`) generates a signing key pair and saves the encrypted
 * session cookie on success — the form itself never touches keys or cookies.
 * A full navigation (not router.push) follows so Server Components re-read the
 * fresh session. The sign-in is a press: a second submit while it is under way, or
 * while the next page loads, would register a second key and, for an enrolled
 * account, open a second challenge.
 */
export function LoginForm({ returnPath }: { returnPath: string })
{
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [pending, press] = usePress();
    const [error, setError] = useState<string | null>(null);

    async function signIn()
    {
        setError(null);
        const result = await authApi.login.call({ body: { email, password } }).catch((error: unknown) =>
        {
            setError(error instanceof InvalidCredentialsError
                ? 'Wrong email or password (seeded admin: see .env.server).'
                : 'Something went wrong. Try again.');

            return null;
        });

        if (result)
        {
            await leaveFor(nextPathOf(result, returnPath));
        }
    }

    return (
        <form onSubmit={asSubmit(() => press(signIn))} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', fontSize: '0.875rem' }}>
                Email
                <input
                    type="email"
                    required
                    autoComplete="email"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    style={{ padding: '0.5rem 0.75rem', border: '1px solid #d4d4d4', borderRadius: 6 }}
                />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', fontSize: '0.875rem' }}>
                Password
                <input
                    type="password"
                    required
                    autoComplete="current-password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    style={{ padding: '0.5rem 0.75rem', border: '1px solid #d4d4d4', borderRadius: 6 }}
                />
            </label>
            {error && <p style={{ margin: 0, color: '#dc2626', fontSize: '0.875rem' }}>{error}</p>}
            <button
                type="submit"
                disabled={pending}
                style={{ padding: '0.6rem 0.75rem', cursor: 'pointer', fontWeight: 600 }}
            >
                {pending ? 'Signing in...' : 'Sign in'}
            </button>
        </form>
    );
}

/**
 * Where a sign-in goes next, the return path carried along: a second step to the
 * confirm page, a required password change or second factor to the security page,
 * and otherwise straight back.
 */
function nextPathOf(result: LoginResult, returnPath: string): string
{
    if (result.mfaRequired && result.challenge)
    {
        return `/auth/mfa?${new URLSearchParams({ challenge: result.challenge.secret, returnUrl: returnPath })}`;
    }

    if (result.passwordChangeRequired || result.secondFactorEnrolmentRequired)
    {
        return `/account/security?${new URLSearchParams({ returnUrl: returnPath })}`;
    }

    return returnPath;
}
