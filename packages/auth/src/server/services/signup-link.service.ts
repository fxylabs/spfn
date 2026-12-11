/**
 * @spfn/auth - Verified-Email Signup Service
 *
 * A signup where the address is proven before a password exists:
 *
 *   request  -> a one-time link is emailed
 *   confirm  -> the link is exchanged for a short-lived password-setup session
 *   password -> the account is created, the device registered, the user signed in
 *
 * The link token and the setup secret are bearer credentials, so neither is ever
 * stored. Only their SHA-256 hashes are, and lookup is by hash. A database dump
 * therefore yields nothing that can be presented to either step.
 *
 * The six-digit-code registration path is untouched and remains the default; this
 * is a second entry point to the same account creation, not a replacement.
 */

import { runInTransaction } from '@spfn/core/db';
import { env } from '@spfn/auth/config';
import { InvalidSignupLinkError, InvalidSignupSetupSessionError } from '@spfn/auth/errors';
import { authLogger } from '../logger';
import { signupLinkTokensRepository, usersRepository } from '../repositories';
import type { SignupLinkToken } from '../entities/signup-link-tokens';
import { normalizeEmail } from '../helpers/email';
import {
    destroyIdentityPiiSubjectBestEffort,
    getIdentityPiiConfig,
    isEmailPiiToken,
    PlaintextEmailDisallowedError,
    resolveStoredEmailPlaintext,
} from '../lib/identity-pii';
import { hashCredential, mintCredential } from '../lib/link-credentials';
import { deliverLinkMail } from '../lib/link-mail-delivery';
import { issueSignupLink } from './link-mail.service';
import { noticeAccountExistsOnce } from './verification.service';
import { createVerifiedAccount, newAccountSubject } from './auth.service';
import { admitNewPassword } from './password-rule.service';
import type { AdmittedPassword } from '../lib/password-rule';
import type { RegisterResult } from './auth.service';
import type { KeyAlgorithmType, KeyPlatformType } from '../types';

/**
 * Re-exported so the existing import path keeps working. The rule itself moved to
 * `src/lib/return-path.ts`, which imports nothing — the OAuth callback component
 * runs in the browser and needs the same check without any server code behind it.
 */
export { isSafeReturnPath } from '../../lib/return-path';

export interface RequestSignupLinkParams
{
    email: string;
    returnPath?: string;
}

export interface RequestSignupLinkResult
{
    success: boolean;
    expiresAt: string;
}

/**
 * Step 1 — issue a confirmation link for an address.
 *
 * Answers identically whether or not the address already has an account. When it
 * does, the owner gets a notice instead of a usable link, through the same
 * dedupe window the six-digit-code path uses.
 *
 * Requesting again is how a resend works: every live link for the address is
 * superseded first, so the newest link is the only one that opens, and any setup
 * session already opened from an older link dies with it.
 *
 * Neither branch sends mail: both hand it to `auth.link-mail`, so the answer
 * costs the same database work whichever one ran. With no pg-boss initialised
 * the mail still goes out on this request — see `lib/link-mail-delivery.ts`.
 */
export async function requestSignupLinkService(
    params: RequestSignupLinkParams,
): Promise<RequestSignupLinkResult>
{
    const email = params.email.trim();
    const returnPath = params.returnPath;
    const expiresAt = new Date(Date.now() + (env.SPFN_AUTH_SIGNUP_LINK_TTL_MINUTES ?? 30) * 60_000);

    // An address stored in another case counts as an account
    const existingMatch = await usersRepository.findByFoldedEmail(email);
    if (existingMatch.kind !== 'none')
    {
        await noticeAccountExistsOnce(
            email,
            'email',
            existingMatch.kind === 'account' ? existingMatch.user : undefined,
        );

        // Same shape, same fields, same expiry arithmetic as the branch below —
        // the two cases must be indistinguishable to the caller.
        return { success: true, expiresAt: expiresAt.toISOString() };
    }

    const piiConfig = getIdentityPiiConfig();
    if (piiConfig)
    {
        const normalizedEmail = normalizeEmail(email);
        const setupTtlMs = (env.SPFN_AUTH_SIGNUP_SETUP_TTL_MINUTES ?? 15) * 60_000;
        const retentionUntil = new Date(expiresAt.getTime() + setupTtlMs);
        const row = await runInTransaction(async () =>
        {
            const protectedSignup = await piiConfig.port.protectAccountEmail({
                email: normalizedEmail,
                retentionUntil,
            });
            if (!isEmailPiiToken(protectedSignup.emailToken))
            {
                throw new PlaintextEmailDisallowedError();
            }

            await signupLinkTokensRepository.supersedeLiveForEmail(normalizedEmail, protectedSignup.lookupDigest);

            return await signupLinkTokensRepository.createPending({
                email: protectedSignup.emailToken,
                emailLookupDigest: protectedSignup.lookupDigest,
                emailSubjectId: protectedSignup.subjectId,
                returnPath: returnPath ?? null,
                expiresAt,
            });
        }, { context: 'auth:signup-link-request' });

        await deliverLinkMail({ kind: 'signup-link', rowId: row.id }, () => issueSignupLink(row.id));

        return { success: true, expiresAt: expiresAt.toISOString() };
    }

    await signupLinkTokensRepository.supersedeLiveForEmail(email);

    // The row is written without a token: minting belongs to whoever sends the
    // mail, and until then a hash-less row matches no lookup.
    const row = await signupLinkTokensRepository.createPending({
        email,
        returnPath: returnPath ?? null,
        expiresAt,
    });

    await deliverLinkMail({ kind: 'signup-link', rowId: row.id }, () => issueSignupLink(row.id));

    return { success: true, expiresAt: expiresAt.toISOString() };
}

/**
 * Why a presented link cannot be used, or null if it can.
 *
 * The caller turns every reason into one generic refusal; the reason exists for
 * the log.
 */
function linkRefusalReason(row: SignupLinkToken | null): string | null
{
    if (!row)
    {
        return 'unknown token';
    }

    if (row.completedAt)
    {
        return 'signup already completed';
    }

    if (row.supersededAt)
    {
        return 'superseded by a newer request';
    }

    if (row.consumedAt)
    {
        return 'link already used';
    }

    if (new Date() > new Date(row.expiresAt))
    {
        return 'link expired';
    }

    return null;
}

export interface ConfirmSignupLinkParams
{
    token: string;
}

export interface ConfirmSignupLinkResult
{
    email: string;
    returnPath: string | null;
    /** Handed to the proxy interceptor, which moves it into an HttpOnly cookie. */
    setupSecret: string;
    setupExpiresAt: string;
}

/**
 * Step 2 — exchange a link for a password-setup session.
 *
 * Nothing binds the row to a device or a browser, which is what lets someone
 * request the link on a laptop and open it on a phone.
 */
export async function confirmSignupLinkService(
    params: ConfirmSignupLinkParams,
): Promise<ConfirmSignupLinkResult>
{
    const row = await signupLinkTokensRepository.findByTokenHash(hashCredential(params.token));
    const refusal = linkRefusalReason(row);

    if (refusal || !row)
    {
        authLogger.service.warn('Signup link refused', { reason: refusal });

        throw new InvalidSignupLinkError();
    }

    // Between issuing the link and opening it, the address may have gained an
    // account through another path. Letting the link through here would hand a
    // password-setup session for an address that is already owned.
    const checkEmail = await resolveStoredEmailPlaintext(row.email, { recordSend: false });
    if (!checkEmail || (await usersRepository.findByFoldedEmail(checkEmail)).kind !== 'none')
    {
        authLogger.service.warn('Signup link refused', { reason: !checkEmail ? 'signup subject destroyed' : 'account created meanwhile' });

        throw new InvalidSignupLinkError();
    }

    const setupTtlMinutes = env.SPFN_AUTH_SIGNUP_SETUP_TTL_MINUTES ?? 15;
    const setupExpiresAt = new Date(Date.now() + setupTtlMinutes * 60_000);
    const setup = mintCredential();

    // Conditional update: two confirms racing on one link produce one winner.
    const claimed = await signupLinkTokensRepository.claimLink(row.id, setup.hash, setupExpiresAt);

    if (!claimed)
    {
        authLogger.service.warn('Signup link refused', { reason: 'lost the claim race' });

        throw new InvalidSignupLinkError();
    }

    return {
        email: claimed.email,
        returnPath: claimed.returnPath,
        setupSecret: setup.secret,
        setupExpiresAt: setupExpiresAt.toISOString(),
    };
}

export interface CompleteSignupParams
{
    setupSecret?: string;
    password: string;
    publicKey: string;
    keyId: string;
    fingerprint: string;
    algorithm?: KeyAlgorithmType;
    deviceName?: string;
    platform?: KeyPlatformType;
    metadata?: Record<string, unknown>;
    /** Client address of the request, from `deviceProvenance` at the route. */
    ip?: string;
    /** `user-agent` of the request, already truncated at the route. */
    userAgent?: string;
    /** Whether proxy-guard recognised the trusted Next.js proxy (`deviceProvenance`). */
    webProxy?: boolean;
}

/**
 * Why a presented setup session cannot be used, or null if it can.
 */
function setupRefusalReason(row: SignupLinkToken | null): string | null
{
    if (!row)
    {
        return 'unknown setup session';
    }

    if (row.completedAt)
    {
        return 'setup session already used';
    }

    if (row.supersededAt)
    {
        return 'superseded by a newer request';
    }

    if (!row.setupExpiresAt || new Date() > new Date(row.setupExpiresAt))
    {
        return 'setup session expired';
    }

    return null;
}

/**
 * Step 3 — set the password, which is what creates the account.
 *
 * The session is found and the app's password rule asked first, outside any
 * transaction: the rule may wait on anything (a breached-password lookup), and
 * no connection should wait with it. Then one transaction claims the session
 * and creates the account: the user row, the device key and the completion
 * mark commit together. A device-key failure must not leave an account nobody
 * can sign into, and a completion mark must not survive a rolled-back account.
 * A session used, superseded or expired while the rule was asked is refused by
 * the claim, as one found so is refused before it.
 *
 * A refusal that is the user's to fix — a weak password, an app policy that
 * rejects the registration — leaves the setup session usable, so the fix is
 * retyping the password rather than requesting a fresh email.
 */
export async function completeSignupService(
    params: CompleteSignupParams,
): Promise<RegisterResult>
{
    if (!params.setupSecret)
    {
        throw new InvalidSignupSetupSessionError();
    }

    const row = await signupLinkTokensRepository.findBySetupSecretHash(hashCredential(params.setupSecret));
    const refusal = setupRefusalReason(row);

    if (refusal || !row)
    {
        authLogger.service.warn('Signup setup session refused', { reason: refusal });

        throw new InvalidSignupSetupSessionError();
    }

    const resolvedEmail = await resolveStoredEmailPlaintext(row.email, { recordSend: false });
    if (!resolvedEmail)
    {
        authLogger.service.warn('Signup setup session refused', { reason: 'signup subject destroyed' });

        throw new InvalidSignupSetupSessionError();
    }

    const password = await admitNewPassword(params.password, '/password', () => newAccountSubject('signup-link', resolvedEmail, undefined));

    return await runInTransaction(() => claimAndCreateAccount(row.id, resolvedEmail, params, password), { context: 'auth:signup-complete' });
}

/**
 * Claim the setup session, then create the account on it.
 *
 * Claim first: the mark is what makes this session one-time, and claiming
 * before creating the account means two concurrent submits cannot both reach
 * account creation. The transaction rolls the mark back with everything else
 * if creation then fails, which is what keeps a refused registration retryable.
 */
async function claimAndCreateAccount(
    rowId: number,
    resolvedEmail: string,
    params: CompleteSignupParams,
    password: AdmittedPassword,
): Promise<RegisterResult>
{
    const claimed = await signupLinkTokensRepository.claimSetupSession(rowId);

    if (!claimed)
    {
        authLogger.service.warn('Signup setup session refused', { reason: 'used, superseded or expired since it was found' });

        throw new InvalidSignupSetupSessionError();
    }

    const result = await createVerifiedAccount({
        email: resolvedEmail,
        password,
        publicKey: params.publicKey,
        keyId: params.keyId,
        fingerprint: params.fingerprint,
        algorithm: params.algorithm,
        deviceName: params.deviceName,
        platform: params.platform,
        metadata: params.metadata,
        ip: params.ip,
        userAgent: params.userAgent,
        webProxy: params.webProxy,
        channel: 'signup-link',
    });

    const piiConfig = getIdentityPiiConfig();
    if (piiConfig && claimed.emailSubjectId)
    {
        await destroyIdentityPiiSubjectBestEffort(piiConfig.port, claimed.emailSubjectId, 'signup_completed');
    }

    return result;
}
