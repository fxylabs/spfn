'use client';

import { useState } from 'react';
import { authApi } from '@spfn/auth';
import { InvalidCredentialsError, StepUpRequiredError } from '@spfn/auth/errors';

import { asSubmit, leaveFor, usePress } from '@/lib/use-press';

/**
 * The password change. On 204 the same session is admitted everywhere, so the form
 * navigates on to `returnPath` with a full page load, still inside the press: a
 * second submit sends no second change, before the answer or after it.
 */
export function PasswordForm({ returnPath }: { returnPath: string })
{
    const [problem, setProblem] = useState<string | null>(null);
    const [pressed, press] = usePress();

    async function change(form: FormData)
    {
        setProblem(null);
        const changed = await authApi.changePassword.call({ body: {
            currentPassword: String(form.get('currentPassword')),
            newPassword: String(form.get('newPassword')),
        } }).then(() => true, (error: unknown) =>
        {
            // A new password the rule refuses, or equal to the current one, is a ValidationError with the reason
            setProblem(error instanceof InvalidCredentialsError ? 'Your current password is not that.'
                : error instanceof StepUpRequiredError ? 'Confirm your second factor first.'
                    : error instanceof Error ? error.message : 'Something went wrong. Try again.');

            return false;
        });

        if (changed)
        {
            await leaveFor(returnPath);
        }
    }

    return (
        <form onSubmit={asSubmit(form => press(() => change(form)))} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', fontSize: '0.875rem' }}>
                Current password
                <input name="currentPassword" type="password" autoComplete="current-password" required style={{ padding: '0.5rem 0.75rem' }} />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', fontSize: '0.875rem' }}>
                New password
                <input name="newPassword" type="password" autoComplete="new-password" required style={{ padding: '0.5rem 0.75rem' }} />
            </label>
            {problem && <p style={{ margin: 0, color: '#dc2626' }}>{problem}</p>}
            <button disabled={pressed} style={{ padding: '0.6rem 0.75rem', fontWeight: 600 }}>Change password</button>
        </form>
    );
}
