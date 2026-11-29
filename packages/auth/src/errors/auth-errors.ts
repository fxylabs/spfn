/**
 * Authentication & Authorization Error Classes
 *
 * Custom error classes for auth-specific scenarios
 */

import {
    BadRequestError,
    ValidationError,
    UnauthorizedError,
    ForbiddenError,
    ConflictError,
    NotFoundError,
    HttpError,
    InternalServerError,
    GoneError,
    ServiceUnavailableError,
    TooManyRequestsError,
} from '@spfn/core/errors';
import { OAUTH_ERROR_MESSAGES } from '../lib/oauth-error-reason';

/**
 * Invalid Credentials Error (401)
 *
 * Thrown when login credentials are incorrect
 */
export class InvalidCredentialsError extends UnauthorizedError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'Invalid credentials', details: data.details });
        this.name = 'InvalidCredentialsError';
    }
}

/**
 * Invalid Token Error (401)
 *
 * Thrown when authentication token is invalid or malformed
 */
export class InvalidTokenError extends UnauthorizedError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'Invalid authentication token', details: data.details });
        this.name = 'InvalidTokenError';
    }
}

/**
 * Invalid Social Token Error (401)
 *
 * Thrown when a social provider id_token fails verification
 * (bad signature, wrong issuer/audience, expired, or nonce mismatch).
 */
export class InvalidSocialTokenError extends UnauthorizedError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'Invalid social id_token', details: data.details });
        this.name = 'InvalidSocialTokenError';
    }
}

/**
 * Token Expired Error (401)
 *
 * Thrown when authentication token has expired
 */
export class TokenExpiredError extends UnauthorizedError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'Authentication token has expired', details: data.details });
        this.name = 'TokenExpiredError';
    }
}

/**
 * Key Expired Error (401)
 *
 * Thrown when public key has expired
 */
export class KeyExpiredError extends UnauthorizedError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'Public key has expired', details: data.details });
        this.name = 'KeyExpiredError';
    }
}

/**
 * Key Revoked Error (401)
 *
 * The key a request was signed with can no longer act: it was revoked, its key
 * generation ended (a sign-out everywhere), or no such key was ever registered.
 * A session holding it is over — sign in again. Answered only by an admission
 * refusal (`admissionRefusalError`); every other 401 is some other class.
 */
export class KeyRevokedError extends UnauthorizedError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'Invalid or revoked key', details: data.details });
        this.name = 'KeyRevokedError';
    }
}

/**
 * Account Not Found Error (401)
 *
 * The account a live credential belongs to no longer exists. A session of it is
 * over. Answered only by an admission refusal (`admissionRefusalError`).
 */
export class AccountNotFoundError extends UnauthorizedError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'User not found', details: data.details });
        this.name = 'AccountNotFoundError';
    }
}

/**
 * Account Disabled Error (403)
 *
 * Thrown when user account is disabled or inactive — except on the password
 * channels (`/login`, `deletion/cancel`), which answer it as a wrong password
 * (`InvalidCredentialsError`) so the answer never says the password was right.
 */
export class AccountDisabledError extends ForbiddenError
{
    constructor(data: { status?: string; message?: string; details?: Record<string, any> } = {})
    {
        const status = data.status || 'disabled';
        super({
            message: data.message || `Account is ${status}`,
            details: { status, ...data.details },
        });
        this.name = 'AccountDisabledError';
    }
}

/**
 * Account Pending Deletion Error (403)
 *
 * Thrown on sign-in (passkey/OAuth/device code) and by `authenticate` when the
 * account is within its deletion grace period. Carries `purgeScheduledAt` so the
 * client can offer a recovery flow instead of a generic "disabled" message.
 * Password sign-in answers it as a wrong password (`InvalidCredentialsError`).
 */
export class AccountPendingDeletionError extends ForbiddenError
{
    constructor(data: { purgeScheduledAt?: string; message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'Account is scheduled for deletion',
            details: { status: 'pending_deletion', purgeScheduledAt: data.purgeScheduledAt, ...data.details },
        });
        this.name = 'AccountPendingDeletionError';
    }
}

/**
 * Deletion Already Requested Error (409)
 *
 * Thrown when requesting deletion for an account that already has a pending
 * deletion request (or has already been purged).
 */
export class DeletionAlreadyRequestedError extends ConflictError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'Account deletion has already been requested', details: data.details });
        this.name = 'DeletionAlreadyRequestedError';
    }
}

/**
 * Deletion Not Requested Error (404)
 *
 * Thrown when trying to cancel/purge a deletion for an account that has no
 * pending deletion request.
 */
export class DeletionNotRequestedError extends NotFoundError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'No pending account deletion request found', details: data.details });
        this.name = 'DeletionNotRequestedError';
    }
}

/**
 * Immediate Deletion Not Allowed Error (403)
 *
 * Thrown when a self-service caller requests `immediate: true` but the server
 * has not enabled `deletion.allowSelfImmediate`.
 */
export class ImmediateDeletionNotAllowedError extends ForbiddenError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'Immediate self-service deletion is not enabled', details: data.details });
        this.name = 'ImmediateDeletionNotAllowedError';
    }
}

/**
 * Purge Hook Failed Error (500)
 *
 * The app's `deletion.onPurge` hook threw, so the purge rolled back and the
 * next sweep retries it. The hook was handed the account's email and phone, and
 * what it throws may quote them, so this error keeps none of it: not as its
 * `cause`, not in any field. It says which hook failed, for which deletion
 * request, and what the hook threw by identifiers only — its class name and,
 * when a database statement failed, the SQLSTATE — so any logger, serializer
 * or response body may carry it whole.
 */
export class PurgeHookFailedError extends InternalServerError
{
    readonly requestId: number;
    readonly hookErrorClass: string;
    readonly hookErrorCode?: string;

    constructor(data: { requestId: number; hookErrorClass: string; hookErrorCode?: string })
    {
        super({
            message: `deletion.onPurge failed for deletion request ${data.requestId}: ${data.hookErrorClass}`
                + (data.hookErrorCode === undefined ? '' : ` (SQLSTATE ${data.hookErrorCode})`),
        });
        this.name = 'PurgeHookFailedError';
        this.requestId = data.requestId;
        this.hookErrorClass = data.hookErrorClass;
        this.hookErrorCode = data.hookErrorCode;
    }
}

/**
 * Account Already Exists Error (409)
 *
 * Thrown when trying to register with existing email/phone
 */
export class AccountAlreadyExistsError extends ConflictError
{
    constructor(data: { identifier?: string; identifierType?: 'email' | 'phone'; message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'Account already exists',
            details: {
                identifier: data.identifier,
                identifierType: data.identifierType,
                ...data.details,
            },
        });
        this.name = 'AccountAlreadyExistsError';
    }
}

/**
 * Registration Rejected Error (403)
 *
 * Thrown by the app-injected beforeRegister hook to reject a registration
 * (age gate, domain restriction, block list, ...)
 */
export class RegistrationRejectedError extends ForbiddenError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'Registration rejected', details: data.details });
        this.name = 'RegistrationRejectedError';
    }
}

/**
 * Sign-In Refused Error (403)
 *
 * The application refused this sign-in in its own `signIn.admit`
 * (`createAuthLifecycle({ signIn })`) — a lock after repeated failures, an
 * expired temporary password, anything the app keeps. `details.code` is the
 * app's string, for the client to branch on; the status is always 403.
 *
 * The constructor takes the code where the body carries it, in `details`, so
 * `ErrorRegistry.deserialize` rebuilds the error from its own serialized form.
 *
 * An account the app refuses is answered this, whatever the password was: the
 * refusal says nothing about the credential.
 */
export class SignInRefusedError extends ForbiddenError
{
    constructor(data: { message?: string; details: { code: string } & Record<string, any> })
    {
        super({ message: data.message || 'Sign-in refused', details: data.details });
        this.name = 'SignInRefusedError';
    }
}

/**
 * Password Change Refused Error (403)
 *
 * The application refused this password change — `PUT /_auth/password` or a
 * reset's completion — in its own `passwordChange.admit`
 * (`createAuthLifecycle({ passwordChange })`): an expired temporary password,
 * anything the app keeps. Nothing was written. `details.code` is the app's
 * string, for the client to branch on; the status is always 403. Like
 * `SignInRefusedError`, the code is given in `details`, where the body carries it.
 */
export class PasswordChangeRefusedError extends ForbiddenError
{
    constructor(data: { message?: string; details: { code: string } & Record<string, any> })
    {
        super({ message: data.message || 'Password change refused', details: data.details });
        this.name = 'PasswordChangeRefusedError';
    }
}

/**
 * Password Change Hook Failed Error (500)
 *
 * The app's `passwordChange.admit` or `passwordChange.changed` threw, so the
 * change rolled back: the old password still signs in and the flag is as it
 * was. The hook was handed the account row, address included, and what it
 * throws may quote it, so this error keeps none of it — the rule
 * `PurgeHookFailedError` follows: which hook, which account (`userId`), and
 * what it threw by class name and, when a database statement failed, SQLSTATE.
 */
export class PasswordChangeHookFailedError extends InternalServerError
{
    readonly hook: 'admit' | 'changed';
    readonly userId: number;
    readonly hookErrorClass: string;
    readonly hookErrorCode?: string;

    constructor(data: { hook: 'admit' | 'changed'; userId: number; hookErrorClass: string; hookErrorCode?: string })
    {
        super({
            message: `passwordChange.${data.hook} failed for user ${data.userId}: ${data.hookErrorClass}`
                + (data.hookErrorCode === undefined ? '' : ` (SQLSTATE ${data.hookErrorCode})`),
        });
        this.name = 'PasswordChangeHookFailedError';
        this.hook = data.hook;
        this.userId = data.userId;
        this.hookErrorClass = data.hookErrorClass;
        this.hookErrorCode = data.hookErrorCode;
    }
}

/**
 * Passkey Hook Failed Error (500)
 *
 * The app's `passkey.enrolled` or `passkey.revoked`
 * (`createAuthLifecycle({ passkey })`) threw, so the act rolled back: on
 * `register` no passkey was kept and the challenge is still live; on `revoke`
 * the passkey is still live; on `reset` nothing of the operator's reset was
 * written. The hook runs beside the account's data, and what it throws may
 * quote it, so this error keeps none of it — the rule
 * `PasswordChangeHookFailedError` follows: which hook, on which path, which
 * account (`userId`), and what it threw by class name and, when a database
 * statement failed, SQLSTATE.
 */
export class PasskeyHookFailedError extends InternalServerError
{
    readonly hook: 'enrolled' | 'revoked';
    readonly path: 'register' | 'revoke' | 'reset';
    readonly userId: number;
    readonly hookErrorClass: string;
    readonly hookErrorCode?: string;

    constructor(data: {
        hook: 'enrolled' | 'revoked';
        path: 'register' | 'revoke' | 'reset';
        userId: number;
        hookErrorClass: string;
        hookErrorCode?: string;
    })
    {
        super({
            message: `passkey.${data.hook} failed on ${data.path} for user ${data.userId}: ${data.hookErrorClass}`
                + (data.hookErrorCode === undefined ? '' : ` (SQLSTATE ${data.hookErrorCode})`),
        });
        this.name = 'PasskeyHookFailedError';
        this.hook = data.hook;
        this.path = data.path;
        this.userId = data.userId;
        this.hookErrorClass = data.hookErrorClass;
        this.hookErrorCode = data.hookErrorCode;
    }
}

/**
 * Password Rule Failed Error (500)
 *
 * The app's `password.validate` (`createAuthLifecycle({ password })`) threw, so
 * the new password was neither accepted nor hashed, and nothing was written.
 * The rule was handed the password and the person's address, and what it
 * throws may quote either, so this error keeps none of it — the rule
 * `PasswordChangeHookFailedError` follows: which path (`channel`), and what it
 * threw by class name and, when a database statement failed, SQLSTATE.
 */
export class PasswordRuleFailedError extends InternalServerError
{
    readonly channel: string;
    readonly hookErrorClass: string;
    readonly hookErrorCode?: string;

    constructor(data: { channel: string; hookErrorClass: string; hookErrorCode?: string })
    {
        super({
            message: `password.validate failed on ${data.channel}: ${data.hookErrorClass}`
                + (data.hookErrorCode === undefined ? '' : ` (SQLSTATE ${data.hookErrorCode})`),
        });
        this.name = 'PasswordRuleFailedError';
        this.channel = data.channel;
        this.hookErrorClass = data.hookErrorClass;
        this.hookErrorCode = data.hookErrorCode;
    }
}

/**
 * Invalid Verification Code Error (400)
 *
 * Thrown when verification code is invalid, expired, or already used
 */
export class InvalidVerificationCodeError extends ValidationError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'Invalid verification code', details: data.details });
        this.name = 'InvalidVerificationCodeError';
    }
}

/**
 * Invalid Verification Token Error (400)
 *
 * Thrown when verification token is invalid or expired
 */
export class InvalidVerificationTokenError extends ValidationError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'Invalid or expired verification token', details: data.details });
        this.name = 'InvalidVerificationTokenError';
    }
}

/**
 * Key ID Already Registered Error (409)
 *
 * Thrown when a sign-in submits a keyId that is already taken — the client's own
 * revoked keyId, or a keyId belonging to another user. `keyId` is unique across
 * all users, so either case would collide on insert.
 *
 * The same error covers both cases on purpose: a distinguishable response would
 * let a caller probe whether an arbitrary keyId exists. Revoked stays revoked —
 * the client must generate a fresh keyId and retry.
 */
export class KeyIdAlreadyRegisteredError extends ConflictError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This keyId is already registered. Generate a new keyId and retry.',
            details: data.details,
        });
        this.name = 'KeyIdAlreadyRegisteredError';
    }
}

/**
 * Invalid Key Fingerprint Error (400)
 *
 * Thrown when public key fingerprint doesn't match the public key
 */
export class InvalidKeyFingerprintError extends ValidationError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'Invalid key fingerprint', details: data.details });
        this.name = 'InvalidKeyFingerprintError';
    }
}

/**
 * Key Algorithm Mismatch Error (400)
 *
 * Thrown when the submitted public key's SPKI type is not the one its declared
 * algorithm needs — a P-256 EC key declared RS256, an RSA key declared ES256, a
 * curve other than P-256 declared ES256, or bytes that are no SPKI key at all.
 *
 * The algorithm is stored beside the key and read back at proof verification;
 * nothing re-derives it from the key material. So a mismatch accepted here
 * surfaces only after the device believes it is enrolled, on every request it
 * then makes. It is refused at registration instead, wherever key material is
 * stored: register, login, rotate, invitation acceptance and device start.
 */
export class KeyAlgorithmMismatchError extends ValidationError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'Public key type does not match the declared algorithm',
            details: data.details,
        });
        this.name = 'KeyAlgorithmMismatchError';
    }
}

/**
 * Key Not Found Error (404)
 *
 * Thrown when a key operation names a keyId the caller does not own. It says
 * nothing about whether that keyId exists on another account — the repository
 * scopes every lookup by userId, so the answer is only ever "not yours".
 */
export class KeyNotFoundError extends NotFoundError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'Key not found', details: data.details });
        this.name = 'KeyNotFoundError';
    }
}

/**
 * Revoke-All Link Error (404)
 *
 * Thrown when a signed sign-out-everywhere link cannot be acted on: unknown,
 * expired, already spent, superseded by a newer one, issued against a key
 * generation that has since moved, or belonging to an account that is not
 * active.
 *
 * One error for every one of those, and the same body for each. Telling an
 * expired link from an unknown one would tell whoever is holding a random value
 * that it named a real outstanding link, and the sibling link flows refuse the
 * same way for the same reason. The specific cause is logged.
 *
 * 404 rather than the 401 the password-reset link answers with: there is no
 * credential here to have been wrong. The address the mail went to is the proof,
 * and what the caller presented either names an outstanding link or names
 * nothing.
 */
export class RevokeAllLinkError extends NotFoundError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This sign-out link is no longer valid. Request a new one.',
            details: data.details,
        });
        this.name = 'RevokeAllLinkError';
    }
}

/**
 * Invitation Not Found Error (404)
 *
 * The presented invitation token names no invitation: it was never issued, it
 * was replaced by a resend, or the invitation was deleted. Only the token's
 * hash is stored, so this is the answer to any value that does not hash to a
 * stored one.
 */
export class InvitationNotFoundError extends NotFoundError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'Invitation not found', details: data.details });
        this.name = 'InvitationNotFoundError';
    }
}

/**
 * Invitation No Longer Valid Error (410)
 *
 * The token names an invitation that can no longer be accepted: it was already
 * accepted, it was cancelled, or it expired. The message says which; the
 * inviter can resend it, which issues a new link.
 */
export class InvitationNoLongerValidError extends GoneError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'Invitation is no longer valid', resource: 'Invitation', details: data.details });
        this.name = 'InvitationNoLongerValidError';
    }
}

/**
 * Invitation Changed Error (409)
 *
 * A resend or cancel found the invitation already changed by another request
 * between reading it and writing it — reissued, accepted or cancelled. Nothing
 * was written; a resend's freshly minted token was never stored, so it is not
 * returned. Read the invitation again and decide.
 */
export class InvitationChangedError extends ConflictError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'Invitation was changed by another request', details: data.details });
        this.name = 'InvitationChangedError';
    }
}

/**
 * Config-Owned Mapping Error (409)
 *
 * A runtime change to a role's permissions named a mapping the configuration
 * declares (`rolePermissions`, with the built-ins). Such a mapping is the
 * configuration's: every boot makes it equal to the configuration again, so it
 * is removed there — by dropping it from `rolePermissions` — not through the
 * role service. Nothing was changed.
 */
export class ConfigOwnedMappingError extends ConflictError
{
    readonly code = 'CONFIG_OWNED_MAPPING';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This role-permission mapping is declared in the configuration; remove it from rolePermissions instead.',
            details: data.details,
        });
        this.name = 'ConfigOwnedMappingError';
    }
}

/**
 * Config-Owned Role Error (409)
 *
 * A runtime change named a role the configuration declares (`roles`, with the
 * built-ins): deleting it, or changing a field the configuration declares for
 * it — display name, description, priority. Every boot makes those equal to
 * the configuration again, so they are changed there. `isActive` stays the
 * operator's. Nothing was changed. `details.fields` names the fields refused.
 */
export class ConfigOwnedRoleError extends ConflictError
{
    readonly code = 'CONFIG_OWNED_ROLE';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This role is declared in the configuration; change or remove it there instead.',
            details: data.details,
        });
        this.name = 'ConfigOwnedRoleError';
    }
}

/**
 * Role In Use Error (409)
 *
 * A role was to be deleted while something still names it: accounts that hold
 * it, pending invitations that promise it, or this instance's email-domain
 * policy (`SPFN_AUTH_ROLE_EMAIL_DOMAINS`), which would refuse the next boot.
 * Deleting a role never deletes an account: the operator reassigns the
 * accounts, cancels the invitations and edits the policy first. `details`
 * carries `roleId`, `accounts`, `pendingInvitations` and `emailDomainPolicy`.
 * Nothing was changed.
 */
export class RoleInUseError extends ConflictError
{
    readonly code = 'ROLE_IN_USE';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This role is still in use: reassign its accounts, cancel its pending invitations and remove it from the email-domain policy first.',
            details: data.details,
        });
        this.name = 'RoleInUseError';
    }
}

/**
 * Authority Contended Error (409)
 *
 * A change judged on someone's authority — a caller's, or an inviter's at
 * acceptance — found that person's role in force changed between the read
 * that named it and the lock that holds it, and found it again when the
 * change was judged once more from the start. Each read was right when it was
 * made; the authority kept moving. Asking again resolves it. Nothing was
 * written.
 */
export class AuthorityContendedError extends ConflictError
{
    readonly code = 'AUTHORITY_CONTENDED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'The role this change is judged on changed twice while it was being judged. Try again.',
            details: data.details,
        });
        this.name = 'AuthorityContendedError';
    }
}

/**
 * Device Auth Not Found Error (404)
 *
 * Thrown when a device-code operation names a code the server cannot act on: one
 * that was never issued, and one whose record has already been consumed.
 *
 * Those two are answered identically on purpose. A consumed record is a login
 * that finished, and saying so would tell whoever holds the code that it was
 * real — which is the difference between guessing at random and knowing a guess
 * landed. Every route that accepts a code is rate limited for the same reason.
 */
export class DeviceAuthNotFoundError extends NotFoundError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'Device authorization not found', details: data.details });
        this.name = 'DeviceAuthNotFoundError';
    }
}

/**
 * Device Auth Expired Error (400)
 *
 * Thrown when a device-code operation names a record whose TTL has run out,
 * whatever state it is in. The waiting device starts again; the approver is told
 * the code on the other screen is stale.
 *
 * 400 rather than 401: on the approve and deny routes the caller's own session is
 * fine, and answering 401 would send a signed-in user to a login screen over a
 * code that simply sat too long.
 */
export class DeviceAuthExpiredError extends ValidationError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This device code has expired. Start again on the other device.',
            details: data.details,
        });
        this.name = 'DeviceAuthExpiredError';
    }
}

/**
 * Device Auth Already Handled Error (409)
 *
 * Thrown when an approve, deny or info call names a record that has already been
 * approved or denied. A decision on a device is made once — a second approval
 * would let one code be answered twice, and re-approving a record the owner
 * denied would undo the refusal.
 *
 * This is also what the loser of two concurrent approvals sees, since the
 * transition names the state it moves from and only one call can match it.
 */
export class DeviceAuthAlreadyHandledError extends ConflictError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This device request has already been answered',
            details: data.details,
        });
        this.name = 'DeviceAuthAlreadyHandledError';
    }
}

/**
 * Device Auth Denied Error (403)
 *
 * Thrown when the waiting device polls a record its owner refused. Distinct from
 * a pending answer, and distinct from a code that does not exist: the device
 * asked a person and the person said no, so it should stop polling and say so
 * rather than time out looking like a network fault.
 */
export class DeviceAuthDeniedError extends ForbiddenError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This device request was denied',
            details: data.details,
        });
        this.name = 'DeviceAuthDeniedError';
    }
}

/**
 * Device Link Not Found Error (404)
 *
 * Thrown when a device-link operation names a link the caller cannot act on: a
 * code or handle that was never issued, a link already spent, a code another
 * device already redeemed, and — to the issuer's operations — a link issued by
 * a different key or account.
 *
 * All of those answer alike on purpose. Redeem is public, and telling a guesser
 * "that code is real, someone got there first" is the difference between
 * guessing at random and knowing a guess landed; and a device of the same
 * account that did not issue the link has no business learning it exists.
 */
export class DeviceLinkNotFoundError extends NotFoundError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'Device link not found', details: data.details });
        this.name = 'DeviceLinkNotFoundError';
    }
}

/**
 * Device Link Expired Error (400)
 *
 * Thrown when a device-link operation names a link whose TTL has run out, that
 * its issuer cancelled or replaced, or whose issuing key has been revoked since
 * — whatever state it was in. The issuer shows a fresh code; the new device
 * starts again from it.
 *
 * 400 rather than 401, as `DeviceAuthExpiredError` is: the issuer's own session
 * may be fine, and a 401 would send it to a login screen over a stale code.
 */
export class DeviceLinkExpiredError extends ValidationError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This link code has expired. Show a new code on the signed-in device.',
            details: data.details,
        });
        this.name = 'DeviceLinkExpiredError';
    }
}

/**
 * Device Link Not Redeemed Error (409)
 *
 * Thrown when the issuer confirms or denies a link no device has redeemed yet.
 * There is no device to decide about, and the issuer's screen should still be
 * showing the code.
 */
export class DeviceLinkNotRedeemedError extends ConflictError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'No device has used this link code yet',
            details: data.details,
        });
        this.name = 'DeviceLinkNotRedeemedError';
    }
}

/**
 * Device Link Already Handled Error (409)
 *
 * Thrown when the issuer confirms or denies a link that is already approved,
 * denied or collected, and when it cancels one that is already denied or
 * collected — an approved link nobody has collected yet can still be
 * cancelled. A decision on a device is made once; this is also what the loser
 * of two concurrent decisions is told.
 */
export class DeviceLinkAlreadyHandledError extends ConflictError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This device link has already been answered',
            details: data.details,
        });
        this.name = 'DeviceLinkAlreadyHandledError';
    }
}

/**
 * Device Link Wrong Match Error (400)
 *
 * Thrown when the issuer picks a number that is not the one the redeeming device
 * shows. The link is denied in the same moment and there is no second pick:
 * with three choices a second try would make a blind guess two in three, and a
 * wrong pick most often means the device that redeemed the code is not the one
 * in the issuer's hand.
 *
 * The redeeming device's next poll answers it too, with a message of its own,
 * so that device can say the numbers did not match rather than that it was
 * refused.
 */
export class DeviceLinkWrongMatchError extends ValidationError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'That is not the number on the new device. The link was refused; show a new code to try again.',
            details: data.details,
        });
        this.name = 'DeviceLinkWrongMatchError';
    }
}

/**
 * Device Link Denied Error (403)
 *
 * Thrown when the redeeming device polls a link its issuer refused. The device
 * stops polling and says so rather than timing out. A link that ended on a
 * wrong pick answers `DeviceLinkWrongMatchError` instead.
 */
export class DeviceLinkDeniedError extends ForbiddenError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This device link was denied',
            details: data.details,
        });
        this.name = 'DeviceLinkDeniedError';
    }
}

/**
 * Nonce Key Binding Error (400)
 *
 * Thrown when a native id_token sign-in submits a nonce that is not the public
 * key's fingerprint. The nonce is what the provider echoed back inside the
 * id_token, so tying it to the key is what proves the id_token and the key came
 * from the same device — see the native section of the README.
 */
export class NonceKeyBindingError extends ValidationError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'nonce must be the fingerprint of the submitted public key',
            details: data.details,
        });
        this.name = 'NonceKeyBindingError';
    }
}

/**
 * Native Sign-In Unsupported Error (400)
 *
 * Thrown when a provider is asked for native id_token sign-in and has no
 * implementation for it — a server configuration fact, not something the user
 * did. A client reading this hides that provider's native button instead of
 * asking the user to try again.
 *
 * Split out of ValidationError because the other native-enrollment refusal
 * (linking to an account whose email the provider never verified) needs a
 * different response from the app, and one code cannot ask for two.
 */
export class NativeSignInUnsupportedError extends ValidationError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This provider does not support native id_token sign-in.',
            details: data.details,
        });
        this.name = 'NativeSignInUnsupportedError';
    }
}

/**
 * Invalid Signup Link Error (400)
 *
 * Thrown when an emailed signup confirmation link is unknown, expired, already
 * consumed, or superseded by a newer request for the same address.
 *
 * One error for all four states, on purpose. Distinguishing "expired" from
 * "unknown" tells a caller holding a random token whether it named a real
 * pending signup, which is exactly the enumeration the request step avoids. The
 * specific reason is logged.
 */
export class InvalidSignupLinkError extends ValidationError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This signup link is no longer valid. Request a new one.',
            details: data.details,
        });
        this.name = 'InvalidSignupLinkError';
    }
}

/**
 * Invalid Signup Setup Session Error (401)
 *
 * Thrown when the password-setup session backing a verified-email signup is
 * missing, unknown, expired, superseded or already used.
 *
 * One error for every one of those, on purpose: telling a caller which of them
 * applies tells them whether an address is mid-signup, which is the same
 * enumeration the request step is careful not to leak.
 */
export class InvalidSignupSetupSessionError extends UnauthorizedError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'Password setup session is invalid or has expired. Start the signup again.',
            details: data.details,
        });
        this.name = 'InvalidSignupSetupSessionError';
    }
}

/**
 * Password Reset Link Error (401)
 *
 * Thrown when an emailed password reset link is unknown, expired, already
 * consumed, superseded by a newer request, or belongs to an account that is no
 * longer active.
 *
 * One error for every one of those, on purpose. Distinguishing "expired" from
 * "unknown" tells a caller holding a random token whether it named a real
 * pending reset, which is exactly the enumeration the request step avoids. The
 * specific reason is logged.
 */
export class PasswordResetLinkError extends UnauthorizedError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This password reset link is no longer valid. Request a new one.',
            details: data.details,
        });
        this.name = 'PasswordResetLinkError';
    }
}

/**
 * Password Reset Session Error (401)
 *
 * Thrown when the password-setup session backing a reset is missing, unknown,
 * expired, superseded or already used.
 *
 * One error for every one of those, for the same reason the link error is one
 * error: which of them applies tells a caller whether an account is mid-reset,
 * and that is the enumeration the request step is careful not to leak.
 */
export class PasswordResetSessionError extends UnauthorizedError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'Password reset session is invalid or has expired. Request a new link.',
            details: data.details,
        });
        this.name = 'PasswordResetSessionError';
    }
}

/**
 * Unverified Email Link Error (400)
 *
 * Thrown when a social identity carries an email that already belongs to an
 * account, but the provider never verified it. Linking on an unverified email
 * is account takeover, so the refusal stands and the user is sent to a path
 * that proves the address.
 *
 * This says an account exists for that address. It is not a leak introduced
 * here: the message this replaces already stated the same fact in prose, and
 * the paths that must not disclose account existence (password login, deletion
 * re-auth, verification issuance) answer uniformly and are untouched.
 */
export class UnverifiedEmailLinkError extends ValidationError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message
                || 'Cannot link to existing account with unverified email. Please verify your email with the provider first.',
            details: data.details,
        });
        this.name = 'UnverifiedEmailLinkError';
    }
}

/**
 * OAuth State Expired Error (400)
 *
 * The web OAuth callback came back with a state older than its ten minutes
 * (#126). Raised from jose's own expiry error by type, so the message the
 * browser sees is this fixed sentence and never the library's claim wording.
 * The callback redirects with `reason=expired`; it never reaches a REST body.
 */
export class OAuthStateExpiredError extends ValidationError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This sign-in took longer than ten minutes. Start it again.',
            details: data.details,
        });
        this.name = 'OAuthStateExpiredError';
    }
}

/**
 * OAuth State Invalid Error (400)
 *
 * The web OAuth callback's state cannot be trusted for this browser (#126): it
 * does not decrypt, it names another provider, or the start's cookies are there
 * and none holds its nonce. No cookie at all is `OAuthCookieMissingError`
 * (#129). The callback redirects with `reason=invalid_state`.
 */
export class OAuthStateInvalidError extends ValidationError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This sign-in could not be confirmed as started in this browser. Start it again.',
            details: data.details,
        });
        this.name = 'OAuthStateInvalidError';
    }
}

/**
 * The fixed sentence every OAuth callback path answers with when it finds none
 * of the cookies the start set (#129): the backend callback, the Next.js
 * callback handler and the finalize interceptor.
 */
export const OAUTH_COOKIE_MISSING_MESSAGE = OAUTH_ERROR_MESSAGES.no_cookie;

/**
 * OAuth Cookie Missing Error (400)
 *
 * The web OAuth callback's state decrypted and names this provider, but the
 * request carries none of the CSRF cookies a start sets — neither this start's
 * own nor a legacy one (#129). The browser keeps no cookies for the site, or the
 * sign-in began in another browser. A cookie that exists and holds another nonce
 * is still `OAuthStateInvalidError`. The callback redirects with
 * `reason=no_cookie`; it never reaches a REST body.
 */
export class OAuthCookieMissingError extends ValidationError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || OAUTH_COOKIE_MISSING_MESSAGE,
            details: data.details,
        });
        this.name = 'OAuthCookieMissingError';
    }
}

/**
 * OAuth Provider Error (502)
 *
 * The provider's token exchange or user-info call failed during the web OAuth
 * callback (#126). The library's own message stays in the log; the browser gets
 * this sentence, and the callback redirects with `reason=provider_error`.
 */
export class OAuthProviderError extends HttpError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'The sign-in provider could not complete the sign-in. Try again.',
            statusCode: 502,
            details: data.details,
        });
        this.name = 'OAuthProviderError';
    }
}

/**
 * OAuth Account Not Found Error (400)
 *
 * The web OAuth callback resolved to an account that is no longer there by the
 * time its status is checked. Same status and message as the ValidationError the
 * check has always thrown; its own class so the callback can tell it apart by
 * type (`reason=account_unavailable`). The native route keeps throwing the plain
 * ValidationError its contract declares.
 */
export class OAuthAccountNotFoundError extends ValidationError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'User not found',
            details: data.details,
        });
        this.name = 'OAuthAccountNotFoundError';
    }
}

/**
 * Verification Token Purpose Mismatch Error (400)
 *
 * Thrown when verification token purpose doesn't match expected purpose
 */
export class VerificationTokenPurposeMismatchError extends ValidationError
{
    constructor(data: { expected?: string; actual?: string; message?: string; details?: Record<string, any> } = {})
    {
        const expected = data.expected || 'unknown';
        const actual = data.actual || 'unknown';
        super({
            message: data.message || `Verification token is for ${actual}, but ${expected} was expected`,
            details: { expected, actual, ...data.details },
        });
        this.name = 'VerificationTokenPurposeMismatchError';
    }
}

/**
 * Verification Token Target Mismatch Error (400)
 *
 * Thrown when verification token target doesn't match provided email/phone
 */
export class VerificationTokenTargetMismatchError extends ValidationError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'Verification token does not match provided email/phone',
            details: data.details,
        });
        this.name = 'VerificationTokenTargetMismatchError';
    }
}

/**
 * Reserved Username Error (400)
 *
 * Thrown when trying to use a reserved/prohibited username
 */
export class ReservedUsernameError extends ValidationError
{
    constructor(data: { username?: string; message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This username is reserved',
            details: { username: data.username, ...data.details },
        });
        this.name = 'ReservedUsernameError';
    }
}

/**
 * Username Already Taken Error (409)
 *
 * Thrown when trying to set a username that is already in use
 */
export class UsernameAlreadyTakenError extends ConflictError
{
    constructor(data: { username?: string; message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'Username is already taken',
            details: { username: data.username, ...data.details },
        });
        this.name = 'UsernameAlreadyTakenError';
    }
}

/**
 * Insufficient Permissions Error (403)
 *
 * Thrown when user lacks required permissions for the operation
 */
export class InsufficientPermissionsError extends ForbiddenError
{
    constructor(data: { requiredPermissions?: string[]; message?: string; details?: Record<string, any> } = {})
    {
        const requiredPermissions = data.requiredPermissions || [];
        super({
            message: data.message || `Missing required permissions: ${requiredPermissions.join(', ')}`,
            details: { requiredPermissions, ...data.details },
        });
        this.name = 'InsufficientPermissionsError';
    }
}

/**
 * Insufficient Role Error (403)
 *
 * Thrown when user lacks required role for the operation
 */
export class InsufficientRoleError extends ForbiddenError
{
    constructor(data: { requiredRoles?: string[]; message?: string; details?: Record<string, any> } = {})
    {
        const requiredRoles = data.requiredRoles || [];
        super({
            message: data.message || `Required roles: ${requiredRoles.join(', ')}`,
            details: { requiredRoles, ...data.details },
        });
        this.name = 'InsufficientRoleError';
    }
}

/**
 * Role Email Domain Not Allowed Error (403)
 *
 * Thrown when a role restricted by `SPFN_AUTH_ROLE_EMAIL_DOMAINS` is granted to an
 * account the policy does not admit: an address outside the role's domains, an
 * unverified address, or no address at all. `details.reason` says which
 * (`domain`, `unverified`, `no_email`). The address itself is never carried.
 */
export class RoleEmailDomainNotAllowedError extends ForbiddenError
{
    constructor(data: { roleName?: string; reason?: string; message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || `The account's email does not allow it to hold the role '${data.roleName ?? ''}'`,
            details: { roleName: data.roleName, reason: data.reason, ...data.details },
        });
        this.name = 'RoleEmailDomainNotAllowedError';
    }
}

/**
 * Passkey Challenge Error (401)
 *
 * Thrown when the challenge a WebAuthn ceremony presents is unknown, expired,
 * already spent, minted for the other ceremony, or minted for another account.
 *
 * One error for all five, on purpose. Telling a caller which applies tells them
 * whether a challenge they did not mint exists and what it was for, and the
 * remedy is the same in every case: start the ceremony again.
 */
export class PasskeyChallengeError extends UnauthorizedError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This passkey challenge is no longer valid. Try again.',
            details: data.details,
        });
        this.name = 'PasskeyChallengeError';
    }
}

/**
 * Passkey Verification Error (401)
 *
 * Thrown when an assertion or attestation does not verify: wrong origin, wrong
 * rpId, a bad signature, a regressed signature counter — or, on login, a
 * credential that is unknown or has been revoked.
 *
 * Those last two share this error with the cryptographic failures deliberately.
 * A distinct "no such passkey" would answer, to anyone holding a credential id,
 * whether it is enrolled here — and a revoked credential answering differently
 * from an unknown one would say the account once had it.
 */
export class PasskeyVerificationError extends UnauthorizedError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'Passkey verification failed.',
            details: data.details,
        });
        this.name = 'PasskeyVerificationError';
    }
}

/**
 * Passkey Not Found Error (404)
 *
 * Thrown when a management operation names a passkey the caller does not own,
 * or one already revoked. Every lookup is owner-scoped, so the answer is only
 * ever "not yours" and says nothing about other accounts.
 */
export class PasskeyNotFoundError extends NotFoundError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'Passkey not found',
            details: data.details,
        });
        this.name = 'PasskeyNotFoundError';
    }
}

/**
 * Passkey Already Registered Error (409)
 *
 * Thrown when the credential presented for enrollment is already on file for
 * some account — including one that revoked it. A credential id is reserved for
 * good once used, so this is also the answer to re-enrolling one's own revoked
 * passkey.
 */
export class PasskeyAlreadyRegisteredError extends ConflictError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This passkey is already registered',
            details: data.details,
        });
        this.name = 'PasskeyAlreadyRegisteredError';
    }
}

/**
 * Recent Authentication Required Error (403)
 *
 * Thrown when enrolling or revoking a passkey, or linking or unlinking a
 * provider (#154), from a session that proved itself too long ago and carried
 * no password. The message names neither, since both reach it. Clients branch on `code` to know to
 * prompt for the password rather than to show a generic refusal, so the code is
 * a stable field rather than a message they would have to match on.
 */
export class RecentAuthenticationRequiredError extends ForbiddenError
{
    readonly code = 'RECENT_AUTH_REQUIRED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'Confirm it is you before making this change. Sign in again or send your current password.',
            details: data.details,
        });
        this.name = 'RecentAuthenticationRequiredError';
    }
}

/**
 * OAuth Provider Already Linked Error (409)
 *
 * The account already holds an identity of that provider, and holds one per
 * provider (`UNIQUE (user_id, provider)`): a signed-in user started linking it
 * (#154), or a first sign-in matched the account by email with another identity
 * of the same provider (au5-A3, `reason=provider_already_linked`, native 409).
 * The existing one is unlinked first. Clients branch on `code`.
 */
export class OAuthProviderAlreadyLinkedError extends ConflictError
{
    readonly code = 'OAUTH_PROVIDER_ALREADY_LINKED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This account already has an identity from this provider. Unlink it first.',
            details: data.details,
        });
        this.name = 'OAuthProviderAlreadyLinkedError';
    }
}

/**
 * OAuth Sign-In Contended Error (409)
 *
 * A first sign-in with a provider identity read a premise — no link for the
 * identity, no account holding its email address — that a concurrent sign-in or
 * sign-up made stale by committing the same identity or address first, and the
 * sign-in, run again against what the other one committed, still could not
 * settle it. Signing in again resolves it; nothing was written. The
 * OAuth error page carries `reason=sign_in_contended`.
 */
export class OAuthSignInContendedError extends ConflictError
{
    readonly code = 'OAUTH_SIGN_IN_CONTENDED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'Another sign-in with this identity was in progress. Sign in again.',
            details: data.details,
        });
        this.name = 'OAuthSignInContendedError';
    }
}

/**
 * OAuth Link Not Found Error (404)
 *
 * An unlink (#154) named a provider the caller's account holds no identity of.
 * The lookup is owner-scoped, so the answer says nothing about other accounts.
 */
export class OAuthLinkNotFoundError extends NotFoundError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'No identity from this provider is linked to this account',
            details: data.details,
        });
        this.name = 'OAuthLinkNotFoundError';
    }
}

/**
 * OAuth Link Credential Unsupported Error (403)
 *
 * A link was started by a session signed in through an application's own
 * auth profile. A link completes at the provider's callback, where no session
 * is present, and the callback re-admits the credential that started it
 * (`lib/deferred-stamp.ts`): a device key can be asked again from its row, an
 * application profile only by its verifier on a request — so the callback
 * could not tell whether that session still stands, and the link is refused
 * at the start rather than completed unchecked. Link from a session signed in
 * with a device key. Clients branch on `code`.
 */
export class OAuthLinkCredentialUnsupportedError extends ForbiddenError
{
    readonly code = 'OAUTH_LINK_CREDENTIAL_UNSUPPORTED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'A provider can only be linked from a session signed in with a device key',
            details: data.details,
        });
        this.name = 'OAuthLinkCredentialUnsupportedError';
    }
}

/**
 * Deferred Credential Unsupported Error (403)
 *
 * A two-step procedure — a TOTP enrolment, a passkey registration or step-up,
 * a link, turning session binding off — was started with a credential that
 * cannot start one: an OAuth 2.1 grant. A procedure's record names the
 * credential that started it (`lib/deferred-stamp.ts`), a device key or an
 * application's auth profile, and a grant is neither: it signs with no key and
 * is no session. No `/_auth` route admits a grant today; this is the refusal
 * the stamp makes if one ever reaches it. Clients branch on `code`.
 */
export class DeferredCredentialUnsupportedError extends ForbiddenError
{
    readonly code = 'DEFERRED_CREDENTIAL_UNSUPPORTED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This credential cannot start a two-step procedure',
            details: data.details,
        });
        this.name = 'DeferredCredentialUnsupportedError';
    }
}

/**
 * OAuth Provider Link Only Error (403)
 *
 * A sign-in was started or finished with a provider the app configured as
 * link-only (`oauthProviders[p].signIn: false`, #157). The provider can be
 * linked to and unlinked from a signed-in account; it is never a way in.
 * Clients branch on `code`; the OAuth error page carries `reason=link_only`.
 */
export class OAuthProviderLinkOnlyError extends ForbiddenError
{
    readonly code = 'OAUTH_PROVIDER_LINK_ONLY';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This provider can only be linked to a signed-in account, not used to sign in',
            details: data.details,
        });
        this.name = 'OAuthProviderLinkOnlyError';
    }
}

/**
 * Signup Disabled Error (403)
 *
 * A first social sign-in would have created an account, and the app turned
 * sign-up off (`channels.signup: false` in `createAuthLifecycle({ channels })`). No row
 * is written. A sign-in whose identity is already linked, and one that attaches
 * to an existing account, are not refused. Clients branch on `code`; the OAuth
 * error page carries `reason=signup_disabled`.
 */
export class SignupDisabledError extends ForbiddenError
{
    readonly code = 'SIGNUP_DISABLED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This application does not create accounts by sign-up',
            details: data.details,
        });
        this.name = 'SignupDisabledError';
    }
}

/**
 * Channel Disabled Error (404)
 *
 * A route of a channel that is off (`createAuthLifecycle({ channels })`):
 * sign-up, password reset, device-code login, device link, passkey sign-in,
 * invitations or the self-deletion request. Not found rather than forbidden —
 * to every caller the route is not there — but its own code, so a client can
 * tell "this app does not offer this" from an unknown device code or link.
 * `details.channel` names the channel. Clients branch on `code`.
 */
export class ChannelDisabledError extends NotFoundError
{
    readonly code = 'CHANNEL_DISABLED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This application does not offer this channel',
            details: data.details,
        });
        this.name = 'ChannelDisabledError';
    }
}

/**
 * OAuth Email In Use Error (409)
 *
 * A first sign-in with a provider reported an email that an existing account
 * already holds, and the app set `oauthEmailMatch: 'reject'` (#156). Neither
 * account changes. The details name the provider only — nothing about the
 * existing account or how it signs in. Clients branch on `code`; the OAuth
 * error page carries `reason=email_in_use`.
 */
export class OAuthEmailInUseError extends ConflictError
{
    readonly code = 'OAUTH_EMAIL_IN_USE';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'An account with this email already exists. Sign in to it and link this provider from settings',
            details: data.details,
        });
        this.name = 'OAuthEmailInUseError';
    }
}

/**
 * Last Recovery Credential Error (409)
 *
 * Thrown when revoking a passkey or unlinking a social account (#154) would leave
 * the account with no way back in:
 * no other live passkey, no password, and no linked social account. There is no
 * password reset in this package, so that state is not recoverable by support
 * either — the refusal is the only thing standing between the owner and a
 * locked account.
 *
 * Clients branch on `code` to offer "set a password first" instead of a generic
 * refusal.
 */
export class LastRecoveryCredentialError extends ConflictError
{
    readonly code = 'LAST_RECOVERY_CREDENTIAL';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message
                || 'This is the only way you can sign in. Set a password or link a social account before removing it.',
            details: data.details,
        });
        this.name = 'LastRecoveryCredentialError';
    }
}

/**
 * Session Renewal Required Error (401)
 *
 * Minted by the Next.js proxy, not by the backend: a bound session whose key has
 * run out, on a request the proxy therefore does not forward. The browser's
 * answer is to run the passkey ceremony `renewSession()` wraps and retry, which
 * is the one thing a copied cookie cannot do.
 *
 * Registered here so the proxy's 401 arrives as this class rather than as a bare
 * `ApiError` — the refusal is one an app branches on, and `err instanceof` is
 * how every other branch in this package is written.
 */
export class SessionRenewalRequiredError extends UnauthorizedError
{
    readonly code = 'SESSION_RENEWAL_REQUIRED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This session needs renewing. Confirm with your passkey to continue.',
            details: data.details,
        });
        this.name = 'SessionRenewalRequiredError';
    }
}

/**
 * Session Renewal Refused Error (401)
 *
 * The one answer `session/renew/options` and `session/renew/verify` give to every
 * refusal: a key id that names nothing, someone else's key, an unbound key, a
 * revoked key, a key past its renewal grace, an inactive account, a spent
 * challenge, an assertion that did not verify, a passkey belonging to another
 * account.
 *
 * One answer on purpose. The routes are public — they have to be, since the
 * session they repair is the one that stopped working — and a refusal that
 * varied would tell an unauthenticated caller whether a key id is live, which is
 * exactly what the cookie-copying adversary holds and would want confirmed.
 */
export class SessionRenewalRefusedError extends UnauthorizedError
{
    readonly code = 'SESSION_RENEWAL_REFUSED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This session cannot be renewed. Sign in again.',
            details: data.details,
        });
        this.name = 'SessionRenewalRefusedError';
    }
}

/**
 * Session Context Changed Error (401)
 *
 * Answered by the backend when a bound key is admitted on a request whose
 * `user-agent` names a different browser family than the one the key row
 * recorded (`registered_ua_family`). Browsers do not share cookie jars, so a
 * session that moves between two of them moved because somebody copied it —
 * this is the only defence that acts before the bound key runs out, and it is
 * in the key-refused family: the Next.js proxy's session decision clears the
 * three session cookies on it.
 *
 * An absent `user-agent` is the family `'other'`, compared like any other. A
 * server-side call through the SPFN client carries the browser's own.
 */
export class SessionContextChangedError extends UnauthorizedError
{
    readonly code = 'SESSION_CONTEXT_CHANGED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This session was started in a different browser. Sign in again.',
            details: data.details,
        });
        this.name = 'SessionContextChangedError';
    }
}

/**
 * Session Binding Unavailable Error (400)
 *
 * Thrown when an account asks to bind its session on a deployment where the
 * backend cannot tell a request through the trusted Next.js proxy from a direct
 * one — `proxy-guard` unconfigured, so `clientType` is never `'web'`.
 *
 * A configuration refusal rather than a security one, which is why it is a 400
 * and why the message names what to set: with nothing to distinguish the proxy,
 * every key would be registered unbound and the setting would be a switch that
 * reports success and protects nothing.
 */
export class SessionBindingUnavailableError extends BadRequestError
{
    readonly code = 'SESSION_BINDING_UNAVAILABLE';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message
                || 'Session binding needs a deployment where the backend can recognise the Next.js proxy. '
                + 'Configure proxy-guard (SPFN_PROXY_SIGNATURE_KEYS) and try again.',
            details: data.details,
        });
        this.name = 'SessionBindingUnavailableError';
    }
}

/**
 * Session Reseal Failed Error (500)
 *
 * Minted by the Next.js proxy when a binding change committed on the backend but
 * the session cookie could not be re-sealed to match it.
 *
 * Answered instead of the route's 200, which is the point: the setting has moved
 * and the cookie has not, and the two disagreeing is the state the whole feature
 * is built to avoid — a bound key with a cookie that says unbound is cleared as
 * an ordinary expired session a day later, and an unbound key with a cookie that
 * says bound asks for a renewal the backend will refuse. The three session
 * cookies go with this refusal, so the repair is a sign-in, which mints a cookie
 * that agrees with the row.
 */
export class SessionResealFailedError extends InternalServerError
{
    readonly code = 'SESSION_RESEAL_FAILED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message
                || 'The setting was changed but this session could not be updated. Sign in again.',
            details: data.details,
        });
        this.name = 'SessionResealFailedError';
    }
}

/**
 * Session Seal Failed Error (500)
 *
 * Minted by the Next.js proxy when the backend accepted a sign-in — a key was
 * registered or rotated in — and the proxy could not seal or write the session
 * that holds it.
 *
 * Answered instead of the backend's 200: a success with no session cookie is a
 * sign-in that did not happen, and saying so is what lets the person try again.
 * The proxy asks the backend to revoke the key it could not write, so no key is
 * left on the account that no browser holds.
 */
export class SessionSealFailedError extends InternalServerError
{
    readonly code = 'SESSION_SEAL_FAILED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'Signed in, but this browser\'s session could not be saved. Sign in again.',
            details: data.details,
        });
        this.name = 'SessionSealFailedError';
    }
}

/**
 * Session Decision Missing Error (500)
 *
 * Minted by the Next.js proxy when a rule of this package proposed a session
 * outcome — a new session, a clear, a refresh, a pending cookie — on a request
 * the session decision (`sessionDecisionInterceptor`) is not registered for.
 * Nothing would write the proposal, so a sign-in would answer 200 with no
 * cookie. It is a configuration error: a custom interceptor list must include
 * the decision first, which `authInterceptors` does.
 */
export class SessionDecisionMissingError extends InternalServerError
{
    readonly code = 'SESSION_DECISION_MISSING';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message
                || 'The session decision is not registered: a custom interceptor list must start with '
                + 'sessionDecisionInterceptor — use authInterceptors.',
            details: data.details,
        });
        this.name = 'SessionDecisionMissingError';
    }
}

/**
 * Passkey Config Error (500)
 *
 * Thrown at boot when the passkey relying-party configuration cannot be honoured
 * — an origin that is not https outside localhost, an origin off the rpId, an
 * unsupported user-verification value.
 *
 * A refusal at boot rather than at the first ceremony: every one of these makes
 * every passkey operation fail, and the drift is between environments, so the
 * deploy that introduces it is where it has to surface.
 */
export class PasskeyConfigError extends HttpError
{
    constructor(data: { message: string; details?: Record<string, any> })
    {
        super({
            message: data.message,
            statusCode: 500,
            details: data.details,
        });
        this.name = 'PasskeyConfigError';
    }
}

/**
 * RBAC Sync Busy Error
 *
 * Thrown at boot when a lock the configuration sync (`initializeAuth`) waits
 * for was held for the whole wait; nothing of the sync is written, and the
 * instance is to be started again. `details.lock` says which:
 *
 * - `'configSync'` — another instance's sync held the sync lock. Two syncs
 *   never interleave, so the state a rolling deploy ends in is one
 *   configuration's; this one could not take its turn. `details.holder`
 *   names that instance's backend.
 * - `'role'` — a running change (an operator's transaction) held a role the
 *   sync writes or maps. `details.holders` names the backends holding role
 *   rows once the wait ran out; empty when they have released them since.
 *
 * Each holder as Postgres sees it — backend pid, application name, client
 * address, since when its transaction runs.
 */
export class RbacSyncBusyError extends HttpError
{
    constructor(data: { message: string; details?: Record<string, any> })
    {
        super({
            message: data.message,
            statusCode: 500,
            details: data.details,
        });
        this.name = 'RbacSyncBusyError';
    }
}

/**
 * OAuth2 Unknown Client Error (400)
 *
 * Thrown by the API authorize endpoints when `client_id` names no registered
 * client. One of the two refusals that must NOT be turned into a redirect: with
 * no client there is no registered redirect URI, so the only place left to send
 * the error is the one the request supplied — which is exactly the open redirect
 * this rule exists to close. The consent screen shows it instead.
 */
export class OAuth2UnknownClientError extends ValidationError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'Unknown OAuth client',
            details: { error: 'unknown_client', ...data.details },
        });
        this.name = 'OAuth2UnknownClientError';
    }
}

/**
 * OAuth2 Redirect URI Mismatch Error (400)
 *
 * Thrown when `redirect_uri` is not one the client registered. The second
 * non-redirectable refusal, for the same reason as the first: redirecting the
 * error to an unregistered URI is the attack.
 */
export class OAuth2RedirectUriMismatchError extends ValidationError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'redirect_uri does not match a registered URI for this client',
            details: { error: 'redirect_uri_mismatch', ...data.details },
        });
        this.name = 'OAuth2RedirectUriMismatchError';
    }
}

/**
 * OAuth2 Authorize Redirect Error (400)
 *
 * Every other authorize-time refusal — `invalid_request`, `invalid_scope`,
 * `invalid_target`, `access_denied`. The client and its redirect URI are both
 * known by the time these are decided, so RFC 6749 §4.1.2.1 says the error goes
 * back to the client as query parameters on that URI rather than to the person.
 *
 * The API cannot perform that redirect — it is answering the web app's consent
 * handler, not the browser — so it carries the pieces in `details` and the
 * handler builds the 302. `redirectUri` is the registered-and-matched value, not
 * the raw parameter, which is what makes it safe to send somebody to. `iss` is
 * this server's issuer, which the redirect carries beside `error` (RFC 9207).
 */
export class OAuth2AuthorizeRedirectError extends ValidationError
{
    constructor(data: {
        error: string;
        redirectUri: string;
        state?: string;
        iss: string;
        message?: string;
        details?: Record<string, any>;
    })
    {
        super({
            message: data.message || `OAuth authorize request refused: ${data.error}`,
            details: {
                error: data.error,
                redirectUri: data.redirectUri,
                state: data.state,
                iss: data.iss,
                ...data.details,
            },
        });
        this.name = 'OAuth2AuthorizeRedirectError';
    }
}

/**
 * OAuth2 Grant Not Found Error (404)
 *
 * Thrown by `DELETE /_auth/oauth2/grants/:id` when the caller owns no live grant
 * of that id. A grant belonging to somebody else answers the same way as one
 * that never existed — the id is a number in a URL, and telling the two apart
 * would let anyone count other people's connected clients.
 */
export class OAuth2GrantNotFoundError extends NotFoundError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({ message: data.message || 'No such connected application', details: data.details });
        this.name = 'OAuth2GrantNotFoundError';
    }
}

/**
 * MFA Already Enrolled Error (409)
 *
 * Thrown when `totp/enroll` is called on an account whose TOTP is already
 * confirmed. Replacing a working second factor is `disable` followed by a fresh
 * enrolment, both step-up gated — an enrol that quietly overwrote a confirmed
 * secret would be a way to swap someone's authenticator for your own.
 */
export class MfaAlreadyEnrolledError extends ConflictError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'A second factor is already enrolled on this account',
            details: data.details,
        });
        this.name = 'MfaAlreadyEnrolledError';
    }
}

/**
 * MFA Not Enrolled Error (400)
 *
 * Thrown when a call needs an enrolment that is not there: `totp/confirm` with
 * no pending secret — including the row its own five failed attempts deleted —
 * or `recovery/regenerate` on an account with no second factor. `disable` is
 * deliberately not one of them; it answers 204 either way, because "make sure
 * MFA is off" has already succeeded.
 */
export class MfaNotEnrolledError extends ValidationError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'No second-factor enrolment is in progress on this account',
            details: data.details,
        });
        this.name = 'MfaNotEnrolledError';
    }
}

/**
 * MFA Verification Failed Error (401)
 *
 * Thrown when a submitted code does not verify: a wrong or stale TOTP, a code
 * from a step already spent, a recovery code that is used, from an older
 * generation or another account's, or an assertion from a passkey the owner
 * never marked as a second factor.
 *
 * One body for all of them. Which one applies describes state the caller is
 * guessing at, and the remedy — look at the authenticator again — is the same.
 */
export class MfaVerificationFailedError extends UnauthorizedError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'That code did not verify',
            details: data.details,
        });
        this.name = 'MfaVerificationFailedError';
    }
}

/**
 * Second Factor Locked Error (429)
 *
 * The account gave five wrong second-factor proofs in fifteen minutes, on any
 * route that takes one — `mfa/verify`, `mfa/step-up`, `mfa/totp/confirm` — and
 * accepts none for fifteen minutes after the fifth, right or wrong. One budget
 * per account: signing in again, or trying another route, buys no new tries.
 * The lock ends by itself; the owner was told when it began
 * (`auth.mfa.locked`), and signing in with the first factor is not blocked.
 *
 * Carries `retryAfter` (seconds until the lock ends), which the error handler
 * answers as the `Retry-After` header. `code` is stable for a client to branch
 * on: tell the person when to try again rather than that the code was wrong.
 */
export class SecondFactorLockedError extends TooManyRequestsError
{
    readonly code = 'SECOND_FACTOR_LOCKED';

    constructor(data: { message?: string; retryAfter?: number; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'Too many wrong second-factor codes. Try again later.',
            retryAfter: data.retryAfter,
            details: data.details,
        });
        this.name = 'SecondFactorLockedError';
    }
}

/**
 * Passkey User Verification Required Error (409)
 *
 * `mfa/passkey/mark` on a passkey whose registration did not verify the
 * person — a security key with no PIN, say. Such a credential is possession
 * alone and cannot be a second factor; it still signs its owner in. Register
 * it again with a PIN or biometric set up to mark it.
 */
export class PasskeyUserVerificationRequiredError extends ConflictError
{
    readonly code = 'PASSKEY_USER_VERIFICATION_REQUIRED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This passkey was registered without user verification and cannot be a second factor.',
            details: data.details,
        });
        this.name = 'PasskeyUserVerificationRequiredError';
    }
}

/**
 * Step Up Required Error (403)
 *
 * Thrown when an enrolled account asks for a sensitive change from a device
 * whose second factor was last verified longer ago than the step-up window. A
 * stolen session alone therefore cannot change a password, sign every device
 * out, or take the second factor off.
 *
 * 403 and not 401, on the same reasoning as `RecentAuthenticationRequiredError`,
 * which it sits beside: a 401 on an authenticated route is what a web client
 * reads as "the session is gone", so it would sign the user out instead of
 * asking for a code. Clients branch on `code` to send the user to
 * `POST /_auth/mfa/step-up` and retry.
 */
export class StepUpRequiredError extends ForbiddenError
{
    readonly code = 'STEP_UP_REQUIRED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'Confirm your second factor before making this change.',
            details: data.details,
        });
        this.name = 'StepUpRequiredError';
    }
}

/**
 * Passkey Proof Required Error (403)
 *
 * An account with session binding on was asked to let another credential in —
 * approve a device-code sign-in, issue a device link, add a passkey, set a
 * first password, link a social identity, consent to an OAuth2 client —
 * without a passkey assertion made for that procedure. Binding's premise is
 * that a copied session cannot produce the passkey; a session that could hand
 * out a credential outliving its own key without one would make the copy's
 * hours a way in for good. A second factor or a password does not satisfy it.
 * Turning binding on asks the same proof of every account (`bindingEnable`).
 *
 * 403 and not 401, for `StepUpRequiredError`'s reason. Clients branch on
 * `code`: ask `POST /_auth/session/passkey-proof/options` with the procedure
 * the refusal names (`details.procedure`), run `navigator.credentials.get()`,
 * and send the request again with the assertion as `passkeyResponse`.
 */
export class PasskeyProofRequiredError extends ForbiddenError
{
    readonly code = 'PASSKEY_PROOF_REQUIRED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'Confirm with your passkey before letting another device or credential into this account.',
            details: data.details,
        });
        this.name = 'PasskeyProofRequiredError';
    }
}

/**
 * Second Factor Enrolment Required Error (403)
 *
 * The application requires a second factor
 * (`createAuthLifecycle({ secondFactor: { required: true } })`) and the signed-in
 * account has none of the listed methods. Every signed-in route answers this
 * except the enrolment routes, so the session can do nothing but enrol one.
 *
 * 403 and not 401, for the reason `StepUpRequiredError` is: a 401 on an
 * authenticated route is what a web client reads as "the session is gone", and
 * this session is not gone — it is the one the person enrols with. Clients
 * branch on `code` to send the person to the enrolment screen.
 */
export class SecondFactorEnrolmentRequiredError extends ForbiddenError
{
    readonly code = 'SECOND_FACTOR_ENROLMENT_REQUIRED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'Enrol a second factor before using this account.',
            details: data.details,
        });
        this.name = 'SecondFactorEnrolmentRequiredError';
    }
}

/**
 * Password Change Required Error (403)
 *
 * The signed-in account carries `passwordChangeRequired` — an operator seeded
 * it with a known password — and has not changed it yet. Every signed-in route
 * answers this except the ones that lead to the change (`PUT /_auth/password`,
 * the step-up pair it may ask for, the session read, sign-out), so the session
 * can do nothing but change its password.
 *
 * `details.requirements` lists every requirement the account still has
 * outstanding, in the order they are answered: `'passwordChange'` first, then
 * `'secondFactorEnrolment'` when the second-factor policy also holds the
 * account to enrolling one. An enrolment route stays open while both are.
 *
 * 403 and not 401, for `SecondFactorEnrolmentRequiredError`'s reason: the
 * session is not gone — it is the one the person changes the password with.
 */
export class PasswordChangeRequiredError extends ForbiddenError
{
    readonly code = 'PASSWORD_CHANGE_REQUIRED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'Change your password before using this account.',
            details: data.details,
        });
        this.name = 'PasswordChangeRequiredError';
    }
}

/**
 * Key Out Of Reach Error (403)
 *
 * The request was signed by a key held to a reach (`user_public_keys.reach`),
 * and the route it matched is not one that reach admits. `details.reach` names
 * the reach — `'opsTokens'`: the three ops-token routes and sign-out.
 *
 * 403 and not 401, for `SecondFactorEnrolmentRequiredError`'s reason: the
 * session is not gone — it is still good for what it was let in for.
 */
export class KeyOutOfReachError extends ForbiddenError
{
    readonly code = 'KEY_OUT_OF_REACH';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This key may not be used for this request.',
            details: data.details,
        });
        this.name = 'KeyOutOfReachError';
    }
}

/**
 * Second Factor Method Disabled Error (404)
 *
 * A second-factor route of a method the application does not list
 * (`createAuthLifecycle({ secondFactor: { methods, recoveryCodes } })`). Not found
 * rather than forbidden, as `ChannelDisabledError` is: to every caller the route
 * is not there. `details.method` names it — `'totp'`, `'passkey'` or
 * `'recoveryCodes'`. Clients branch on `code`.
 */
export class SecondFactorMethodDisabledError extends NotFoundError
{
    readonly code = 'SECOND_FACTOR_METHOD_DISABLED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This application does not offer this second-factor method',
            details: data.details,
        });
        this.name = 'SecondFactorMethodDisabledError';
    }
}

/**
 * Second Factor Required Error (409)
 *
 * The application requires a second factor and this change would remove the
 * account's last listed one — `mfa/disable`, unmarking the last marked passkey,
 * or revoking it. Nothing changes. Removing one of several is allowed, and an
 * operator re-issues a factor with `disableMfaService(userId)`, which this does
 * not refuse.
 */
export class SecondFactorRequiredError extends ConflictError
{
    readonly code = 'SECOND_FACTOR_REQUIRED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This application requires a second factor; this one is the last.',
            details: data.details,
        });
        this.name = 'SecondFactorRequiredError';
    }
}

/**
 * Session Pending Mismatch Error (401)
 *
 * Minted by the Next.js proxy: a second-factor verification succeeded at the
 * backend, but the pending cookie this browser is holding was baked for a
 * different challenge or a different device key.
 *
 * The comparison is the whole reason the cookie exists. Without it the proxy
 * would seal whatever private key it happens to be holding around whatever key
 * the verification activated — a person who starts a social login in one tab
 * while a password step-up is outstanding in another would get a session signed
 * with the wrong key, and `authenticate` would refuse every request it made.
 *
 * The key really is active by the time this is raised: the backend accepted the
 * proof and this browser simply cannot prove it is the one that asked. Signing
 * in again is the remedy, and it is a cheap one.
 */
export class SessionPendingMismatchError extends UnauthorizedError
{
    readonly code = 'SESSION_PENDING_MISMATCH';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'This browser did not start that sign-in. Sign in again.',
            details: data.details,
        });
        this.name = 'SessionPendingMismatchError';
    }
}

/**
 * Session Pending Expired Error (401)
 *
 * Minted by the Next.js proxy: a second-factor verification succeeded and there
 * is no pending cookie to seal a session from — ten minutes passed, or the
 * browser that finished the step-up is not the browser that started it.
 *
 * Told apart from a mismatch on purpose. This one is the ordinary way a person
 * meets the end of the window, and the message can say so; a mismatch is a
 * cookie that is present and wrong, which is worth a different line in a log.
 */
export class SessionPendingExpiredError extends UnauthorizedError
{
    readonly code = 'SESSION_PENDING_EXPIRED';

    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'That sign-in took too long. Sign in again.',
            details: data.details,
        });
        this.name = 'SessionPendingExpiredError';
    }
}

/**
 * MFA Config Error (500)
 *
 * Thrown when the at-rest keyring cannot serve a second factor:
 * `SPFN_AUTH_TOKEN_ENCRYPTION_KEYS` is unset, or a stored secret names a key id
 * that has been dropped from it.
 *
 * Deliberately not the 401 a wrong code gets. The two have nothing in common: a
 * wrong code is one person looking at the wrong line of their authenticator,
 * and a broken keyring is every enrolled user locked out at once by a deploy.
 * An operator has to be able to tell them apart from the response alone.
 */
export class MfaConfigError extends HttpError
{
    constructor(data: { message: string; details?: Record<string, any> })
    {
        super({
            message: data.message,
            statusCode: 500,
            details: data.details,
        });
        this.name = 'MfaConfigError';
    }
}

/**
 * User Setting Not Declared Error (404)
 *
 * Thrown when a per-person setting is read or written under a key that neither
 * the library nor the app's `defineUserSettings` declares. Nothing is written.
 */
export class UserSettingNotDeclaredError extends NotFoundError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'User setting not declared',
            details: data.details,
        });
        this.name = 'UserSettingNotDeclaredError';
    }
}

/**
 * Account Busy Error (503)
 *
 * Another change to the same account held its lock (`usersRepository.lockAccount`)
 * for longer than a request waits for it (`ACCOUNT_LOCK_TIMEOUT_MS`). Nothing
 * this request meant to write was written; sending it again once the other
 * change has landed is the answer, so it carries `retryAfter`, which the error
 * handler answers as the `Retry-After` header. Distinct from a database
 * `ConnectionError`: the database answered, the account was busy. On the wire
 * it is the envelope's `code: 'AccountBusyError'`, the name the contract
 * lists — there is no second, upper-case code.
 */
export class AccountBusyError extends ServiceUnavailableError
{
    constructor(data: { message?: string; details?: Record<string, any> } = {})
    {
        super({
            message: data.message || 'Another change to this account is in progress. Try again.',
            retryAfter: 1,
            details: data.details,
        });
        this.name = 'AccountBusyError';
    }
}
