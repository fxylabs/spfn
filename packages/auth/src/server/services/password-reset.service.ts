/**
 * @spfn/auth - Password Reset Service
 *
 * Getting back into an account whose password is gone, using the address the
 * account already proved:
 *
 *   request  -> a one-time link is emailed
 *   confirm  -> the link is exchanged for a short-lived password-setup session
 *   complete -> the new password is written, everything else is signed out,
 *               and the browser that reset is signed in on a fresh device key
 *
 * Mirrors the verified-email signup slice deliberately — same credentials, same
 * hashing, same supersede-on-resend, same interceptor moves — with two
 * differences that matter.
 *
 * First, the request answers identically for *every* input and sends mail only
 * to an account that can be reset. Signup can afford to tell an existing owner
 * "you already have an account"; a reset cannot send anything to a stranger's
 * mailbox, because the mail itself would be the answer to "does this address
 * have an account here".
 *
 * Second, completing it is a credential change on a live account, so it carries
 * the blast radius of `revoke-all` with `includeCurrent`: pending device
 * authorizations are denied and every active key is revoked. Whoever was signed
 * in on the old password is signed out, including the attacker the reset was
 * needed for. (A password change spares the session making it; a reset has no
 * session to spare, and signs this browser in on a fresh key instead.)
 */

import { env } from '@spfn/auth/config';
import { PasswordResetLinkError, PasswordResetSessionError } from '@spfn/auth/errors';
import { ValidationError } from '@spfn/core/errors';
import { onAfterCommit, runInTransaction } from '@spfn/core/db';
import { authLogger } from '../logger';
import {
    deviceAuthorizationsRepository,
    deviceLinksRepository,
    keysRepository,
    passwordResetTokensRepository,
    usersRepository,
} from '../repositories';
import type { PasswordResetToken } from '../entities/password-reset-tokens';
import { normalizeEmail } from '../helpers';
import {
    getIdentityPiiConfig,
    isEmailPiiToken,
    PlaintextEmailDisallowedError,
    resolveStoredEmailPlaintext,
} from '../lib/identity-pii';
import type { AdmittedPasswordHash } from '../lib/password-rule';
import { hashCredential, mintCredential } from '../lib/link-credentials';
import { deliverLinkMail } from '../lib/link-mail-delivery';
import { authPasswordResetEvent } from '../events';
import { issuePasswordResetLink } from './link-mail.service';
import { revokeAllOAuth2GrantsForUser } from './oauth2-grant.service';
import { registerPublicKeyService, type RegisterPublicKeyResult } from './key.service';
import { accountRefusal, admitsAccount } from './admission.service';
import { reportAccountRefusal, signInAttempt } from './sign-in-guard.service';
import { assertPasswordChangeAdmits, reportPasswordChanged } from './password-change-guard.service';
import { admitNewPassword, hashAdmittedPassword } from './password-rule.service';
import { secondFactorEnrolmentFields } from './second-factor-policy.service';
import { updateLastLoginService } from './user.service';
import { assertNewPasswordDiffers, loginBindingFields, type LoginResult } from './auth.service';
import type { KeyAlgorithmType, KeyPlatformType, SessionBindingType } from '../types';

/**
 * The account behind a row, if a reset may still land on it — locked
 * (`usersRepository.lockAccount`) before its status is read, so a suspension
 * committing meanwhile is either seen here or waits for the step and then
 * revokes what it wrote.
 *
 * Re-read at every step that writes, not only at request time: an account can
 * be disabled or asked to be deleted while a link sits in a mailbox, and a link
 * issued before that must not still open it.
 *
 * An account pending deletion is not reset: it is recovered through
 * `/_auth/deletion/cancel`, with the password or a verification code sent to its
 * own address — no password needed — and reset once it is back. The request
 * answers it as it answers every input (no mail), so the pointer belongs in
 * the app's own deletion notice (from `auth.deletion.requested`), never in
 * this answer.
 *
 * At the completion (`signingIn`), the sign-in a reset is, an account refused
 * is told to the app's `settled` once the transaction has rolled back
 * (`reportAccountRefusal`). A link refused at its confirmation is not: no
 * sign-in was attempted yet.
 */
async function lockActiveUserOf(userId: number, signingIn?: CompletePasswordResetParams)
{
    const user = await usersRepository.lockAccount(userId);

    if (!user || admitsAccount(user))
    {
        return user;
    }

    const attempt = signingIn && signInAttempt(user, 'password-reset', signingIn);

    if (attempt)
    {
        await reportAccountRefusal(attempt, await accountRefusal(user), signingIn?.keyId);
    }

    return null;
}

/**
 * Whether an account may be reset by email.
 *
 * `emailVerifiedAt` set, or a password already on the row. The second half is
 * what makes the rule work on accounts that predate it: the register flows
 * proved the address and then never stamped the column, so every password
 * account would otherwise be locked out of the feature. An OAuth-only account
 * whose provider reported the address unverified has neither, and is excluded —
 * for it, a reset would be a way in built on an address nobody proved.
 */
function isResettable(user: { email: string | null; emailVerifiedAt: Date | null; passwordHash: string | null }): boolean
{
    return Boolean(user.email) && (user.emailVerifiedAt !== null || user.passwordHash !== null);
}

export interface RequestPasswordResetParams
{
    email: string;
    returnPath?: string;
}

export interface RequestPasswordResetResult
{
    success: boolean;
    expiresAt: string;
}

/**
 * Step 1 — issue a reset link for an address.
 *
 * Answers identically for every input: the same status, the same two fields, and
 * an `expiresAt` computed the same way whether or not a row was written. An
 * address with no account, an account that cannot be reset, and an account that
 * can are indistinguishable to the caller — only the first of the three gets
 * mail, and it goes to the owner.
 *
 * Requesting again is how a resend works: every live link for the account is
 * superseded first, so the newest link is the only one that opens, and any setup
 * session already opened from an older link dies with it.
 *
 * The eligible branch does not send the mail either — it hands it to
 * `auth.link-mail` — so the two branches differ by a few database writes and not
 * by a mail provider's round trip. With no pg-boss initialised the mail still
 * goes out on this request; see `lib/link-mail-delivery.ts`.
 */
export async function requestPasswordResetService(
    params: RequestPasswordResetParams,
): Promise<RequestPasswordResetResult>
{
    const email = normalizeEmail(params.email);

    // Computed before the branch and used by both, so the value cannot vary with
    // whether a row exists to expire.
    const expiresAt = new Date(Date.now() + (env.SPFN_AUTH_PASSWORD_RESET_LINK_TTL_MINUTES ?? 30) * 60_000);
    const uniformResponse = { success: true, expiresAt: expiresAt.toISOString() };

    // Unconditional: every branch pays for the lookup, and no branch returns
    // before it.
    const user = await usersRepository.findByEmail(email);

    if (!user || !admitsAccount(user) || !isResettable(user))
    {
        authLogger.service.info('Password reset request answered without issuing a link');

        return uniformResponse;
    }

    // The account's live links are its credential state: superseded and
    // replaced under its lock (`usersRepository.lockAccount`), in a transaction
    // of its own that commits before any mail is handed off.
    const row = await runInTransaction(async () =>
    {
        await usersRepository.lockAccount(user.id);
        await passwordResetTokensRepository.supersedeAllLiveByUserId(user.id);

        // The row is written without a token: minting belongs to whoever sends
        // the mail, and until then a hash-less row matches no lookup.
        return await passwordResetTokensRepository.createPending({
            userId: user.id,
            email: user.email!,
            returnPath: params.returnPath ?? null,
            expiresAt,
        });
    }, { context: 'auth:password-reset-request' });

    await deliverLinkMail({ kind: 'password-reset', rowId: row.id }, () => issuePasswordResetLink(row.id));

    return uniformResponse;
}

export interface ConfirmPasswordResetParams
{
    token: string;
}

export interface ConfirmPasswordResetResult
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
 * Nothing binds the row to a device or a browser, which is what lets someone ask
 * for the link on a laptop and open it on a phone.
 */
export async function confirmPasswordResetService(
    params: ConfirmPasswordResetParams,
): Promise<ConfirmPasswordResetResult>
{
    const row = await passwordResetTokensRepository.findLiveByTokenHash(hashCredential(params.token));

    if (!row)
    {
        authLogger.service.warn('Password reset link refused', { reason: 'unknown, spent or expired' });

        throw new PasswordResetLinkError();
    }

    if (getIdentityPiiConfig()?.strictTokenOnly && !isEmailPiiToken(row.email))
    {
        throw new PlaintextEmailDisallowedError();
    }

    const setupTtlMinutes = env.SPFN_AUTH_PASSWORD_RESET_SETUP_TTL_MINUTES ?? 15;
    const setupExpiresAt = new Date(Date.now() + setupTtlMinutes * 60_000);
    const setup = mintCredential();

    // Under the account lock, with the status read off it: a suspension
    // committing meanwhile is seen here, or waits for this claim.
    const claimed = await runInTransaction(async () =>
    {
        if (!await lockActiveUserOf(row.userId))
        {
            authLogger.service.warn('Password reset link refused', { reason: 'account is no longer active' });

            throw new PasswordResetLinkError();
        }

        // Conditional update: two confirms racing on one link produce one winner.
        return await passwordResetTokensRepository.consume(row, setup.hash, setupExpiresAt);
    }, { context: 'auth:password-reset-confirm' });

    if (!claimed)
    {
        authLogger.service.warn('Password reset link refused', { reason: 'lost the claim race' });

        throw new PasswordResetLinkError();
    }

    return {
        email: claimed.email,
        returnPath: claimed.returnPath,
        setupSecret: setup.secret,
        setupExpiresAt: setupExpiresAt.toISOString(),
    };
}

export interface CompletePasswordResetParams
{
    setupSecret?: string;
    password: string;
    publicKey: string;
    keyId: string;
    fingerprint: string;
    algorithm?: KeyAlgorithmType;
    deviceName?: string;
    platform?: KeyPlatformType;
    /** Client address of the request, from `deviceProvenance` at the route. */
    ip?: string;
    /** `user-agent` of the request, already truncated at the route. */
    userAgent?: string;
    /** Whether proxy-guard recognised the trusted Next.js proxy, from the same helper. */
    webProxy?: boolean;
}

/**
 * Write the new password onto the account and make this browser the only thing
 * signed in.
 *
 * The order is the whole point. Pending device authorizations are denied first,
 * because a poll on an approved one would hand out a fresh active key moments
 * after the revocation — the same reasoning `revokeAllKeysService` records.
 * The revoke-all then runs BEFORE the new device key is registered, never after,
 * or the reset would sign out the browser that performed it.
 *
 * No `oldKeyId` is threaded through the way a login does. A login rotates one
 * key; this retires every one of them, the resetting browser's included, so
 * naming one would be a parameter nothing could change the outcome of.
 *
 * Answers what the registration answered, because the caller has to pass it on:
 * this path decides the new key's binding exactly as a sign-in does, and the
 * proxy seals the cookie from the body it gets back — or, on an enrolled
 * account, the second-factor challenge that stands in for it.
 *
 * The revoke-all above runs either way, and so does the claim below. A stolen
 * mailbox is a stolen first credential, so a reset on an enrolled account is
 * stepped up (#95); but the password has genuinely changed and every key has
 * genuinely gone by the time that is decided, which leaves a real state worth
 * naming: signed out everywhere, reset not finished. Rolling either back would
 * be worse — it would make an unfinished step-up a way to keep an old password
 * alive, and a reset link reusable.
 */
async function replaceCredentials(
    row: PasswordResetToken,
    user: { id: number; emailVerifiedAt: Date | null; sessionBinding: SessionBindingType },
    passwordHash: AdmittedPasswordHash,
    params: CompletePasswordResetParams,
): Promise<RegisterPublicKeyResult>
{
    await usersRepository.updateById(user.id, {
        passwordHash,
        passwordChangeRequired: false,
        // The link proved the address; the column should have said so already
        // for accounts created before the register flows stamped it.
        ...(user.emailVerifiedAt ? {} : { emailVerifiedAt: new Date() }),
    });

    await deviceAuthorizationsRepository.denyAllActiveByUserId(user.id);

    // Device links the account issued go with them, for the same reason: an
    // approved link nobody has collected would register a key after this.
    await deviceLinksRepository.expireAllLiveByUserId(user.id);

    // A grant the user gave a CLI carries a refresh token, so a client holding
    // one signs itself back in within the hour — which is exactly the client a
    // global revocation is aimed at. Revoked alongside the device codes, and for
    // the reason they are.
    await revokeAllOAuth2GrantsForUser(user.id);
    await keysRepository.revokeAllActiveByUserId(user.id, 'Revoked by password reset');

    const registered = await registerPublicKeyService({
        userId: user.id,
        keyId: params.keyId,
        publicKey: params.publicKey,
        fingerprint: params.fingerprint,
        algorithm: params.algorithm,
        deviceName: params.deviceName,
        platform: params.platform,
        channel: 'password-reset',
        ip: params.ip,
        userAgent: params.userAgent,
        webProxy: params.webProxy,
        inactiveAccount: () => new PasswordResetSessionError(),
    });

    if (!await passwordResetTokensRepository.complete(row))
    {
        authLogger.service.warn('Password reset session refused', { reason: 'used, superseded or expired since it was found' });

        throw new PasswordResetSessionError();
    }

    return registered;
}

/**
 * Step 3 — set the new password, which is what completes the reset.
 *
 * The setup session is found, the app's password rule asked and the password
 * hashed first, outside any transaction: the rule may wait on anything (a
 * breached-password lookup), and no connection should wait with it. Then one
 * transaction (`resetUnderLock`): the password, the revocations, the new device
 * key and the completion mark commit together. A key registration that failed
 * after the revoke-all would otherwise leave an account with a new password and
 * nothing signed in. An account suspended, or a session used, superseded or
 * expired, while the rule was asked is refused in there, as before it.
 *
 * A refusal that is the user's to fix — a password the app's rule
 * (`password.validate`) or `PasswordSchema` rejects, a body
 * with no device key, the current password on an account that must change it
 * (400 `ValidationError`, the flag kept: #362) — leaves the setup session
 * usable, so the fix is retyping the password rather than asking for a fresh
 * email.
 *
 * The app's `passwordChange` guard (#434) is asked under the account lock
 * before anything is written (`channel: 'reset'`, `required` from the locked
 * row) and told once the reset has written everything; a refusal (403
 * `PasswordChangeRefusedError`) or a throw (500
 * `PasswordChangeHookFailedError`) rolls the reset back, the setup session
 * left as it was.
 *
 * The answer carries the binding fields, like every other path that starts a
 * session. A reset on an account that opted in registers a bound key — 24 hours,
 * renewable only by a passkey — and this route is on the sealing interceptor's
 * list, so a body that did not say so would have the proxy seal a cookie
 * believing the session unbound: no user-agent check for the life of that key,
 * and a sign-out a day later instead of the renewal prompt.
 */
export async function completePasswordResetService(
    params: CompletePasswordResetParams,
): Promise<LoginResult>
{
    // Checked before anything is read or claimed. The device key is injected by
    // the proxy interceptor, so its absence means the request did not come
    // through one; left unchecked, the undefined keyId reaches the key lookup
    // and surfaces as a driver-level 500 that names a column list.
    if (!params.publicKey || !params.keyId || !params.fingerprint)
    {
        throw new ValidationError({ message: 'Device key material is required to reset a password' });
    }

    if (!params.setupSecret)
    {
        throw new PasswordResetSessionError();
    }

    const row = await passwordResetTokensRepository.findLiveSetupBySecretHash(hashCredential(params.setupSecret));

    if (!row)
    {
        authLogger.service.warn('Password reset session refused', { reason: 'unknown, spent or expired' });

        throw new PasswordResetSessionError();
    }

    if (getIdentityPiiConfig()?.strictTokenOnly && !isEmailPiiToken(row.email))
    {
        throw new PlaintextEmailDisallowedError();
    }

    // The app's password rule, before the account is read: asked with what the
    // setup session holds, so its answer is the same whether the account is
    // still active or not. Hashed here too, before the transaction: the hash is
    // the slow step.
    const passwordHash = await hashAdmittedPassword(await admitNewPassword(params.password, '/password', async () => ({
        channel: 'reset',
        userId: row.userId,
        email: await resolveStoredEmailPlaintext(row.email, { recordSend: false }),
        phone: null,
    })));

    return await runInTransaction(() => resetUnderLock(row, passwordHash, params), { context: 'auth:password-reset-complete' });
}

/**
 * The reset itself, in its one transaction: the account locked and read
 * active, the guard asked, the credentials replaced and the session started.
 */
async function resetUnderLock(
    row: PasswordResetToken,
    passwordHash: AdmittedPasswordHash,
    params: CompletePasswordResetParams,
): Promise<LoginResult>
{
    const user = await lockActiveUserOf(row.userId, params);

    if (!user)
    {
        authLogger.service.warn('Password reset session refused', { reason: 'account is no longer active' });

        throw new PasswordResetSessionError();
    }

    // Under the lock, before anything is written: the refusal leaves the setup
    // session live, so the person retypes a different password.
    if (user.passwordChangeRequired)
    {
        await assertNewPasswordDiffers(params.password, user.passwordHash);
    }

    // A reset clears `passwordChangeRequired` as a change does, so the app's
    // guard sees it too (#434) — or a flagged account would set up through
    // the link without the app's say.
    const attempt = { user, required: user.passwordChangeRequired, channel: 'reset' } as const;
    await assertPasswordChangeAdmits(attempt);

    const registered = await replaceCredentials(row, user, passwordHash, params);
    await reportPasswordChanged(attempt);

    // The reset happened whether or not a second factor is still to come: the
    // password is new and every key is gone, which is what this event announces.
    onAfterCommit(() => authPasswordResetEvent.emit({
        userId: String(user.id),
        email: row.email,
    }));

    return registered.pending
        ? { mfaRequired: true, challenge: registered.challenge }
        : await signedInByReset(user, registered);
}

/** The answer of a reset that needs no second factor: the session it started. */
async function signedInByReset(
    user: { id: number; publicId: string; email: string | null; phone: string | null },
    registered: Extract<RegisterPublicKeyResult, { pending: false }>,
): Promise<LoginResult>
{
    await updateLastLoginService(user.id);

    return {
        mfaRequired: false,
        userId: String(user.id),
        publicId: user.publicId,
        email: user.email || undefined,
        phone: user.phone || undefined,
        ...loginBindingFields(registered),
        ...await secondFactorEnrolmentFields(user.id),
    };
}
