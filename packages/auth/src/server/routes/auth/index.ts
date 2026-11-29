/**
 * @spfn/auth - Auth Routes
 *
 * Thin route handlers that delegate to services
 */

import {
    EmailSchema, PhoneSchema, PasswordSchema, TargetTypeSchema, VerificationPurposeSchema,
    DeviceNameSchema, PlatformSchema, UserCodeSchema, PasskeyProofResponseSchema, DeviceAuthPollResponseSchema,
    PublicKeySchema, KeyIdSchema, FingerprintSchema, LinkIdSchema, MatchChoiceSchema,
} from '../schema';
import { getAuth, getUser } from '../../helpers';
import { KEY_ALGORITHM, KEY_REACH } from '../../types';
import { KeyNotFoundError } from '@spfn/auth/errors';
import { ValidationError } from '@spfn/core/errors';
import {
    changePasswordService,
    loginService,
    logoutService,
    registerService,
    rotateKeyService,
    listKeysService,
    revokeKeyService,
    revokeAllKeysService,
    sendVerificationCodeService,
    verifyCodeService,
    getAuthSessionService,
    issueOneTimeTokenService,
    signingKeyOf,
    requestSignupLinkService,
    confirmSignupLinkService,
    completeSignupService,
    isSafeReturnPath,
    startDeviceAuthService,
    pollDeviceAuthService,
    getDeviceAuthInfoService,
    approveDeviceAuthService,
    denyDeviceAuthService,
    issueDeviceLinkService,
    redeemDeviceLinkService,
    getDeviceLinkStatusService,
    confirmDeviceLinkService,
    denyDeviceLinkService,
    cancelDeviceLinkService,
    pollDeviceLinkService,
    checkPasskeyProof,
    type DeviceLinkIssuer,
    type DeviceLinkNarrowing,
} from '../../services';
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { Transactional } from '@spfn/core/db';
import { rateLimitPolicy } from '@spfn/core/middleware';
import { byIpAndAccount, byIpAndTarget, byIpAndCaller } from '../../lib/rate-limit-keys';
import { defineRouter, route } from '@spfn/core/route';
import { deviceProvenance } from '../../lib/device-provenance';
import { channelStates } from '../../lib/channels-config';
import { terminalLinkPage } from '../../lib/terminal-link-page';
import { authenticateForSignOut } from '../../middleware/authenticate-for-sign-out';
import { reportDatabaseErrors } from '../../middleware/report-database-errors';
import { deviceAuthLongPoll, DEVICE_AUTH_WAITED_MILLIS } from '../../middleware/device-auth-long-poll';
import {
    deviceLinkPollLongPoll,
    deviceLinkStatusLongPoll,
    DEVICE_LINK_WAITED_MILLIS,
} from '../../middleware/device-link-long-poll';

// NOTE: a POST /_auth/exists endpoint was removed deliberately — it answered
// account existence directly (user enumeration). Existence is no longer exposed;
// the login path compares a dummy hash for an unknown account (see loginService),
// though with a sign-in guard configured an account's lock writes a commit record
// an unknown identifier's does not (about 0.85 ms, #486). Don't reintroduce an
// existence check without revisiting that posture.

/**
 * POST /_auth/codes - Send verification code
 * Sends a 6-digit verification code to email or phone
 */
export const sendVerificationCode = route.post('/_auth/codes')
    .input({
        body: Type.Object({
            target: Type.String({
                description: 'Email address, or phone number in E.164 format (+821012345678); must match targetType',
            }),
            targetType: TargetTypeSchema,
            purpose: VerificationPurposeSchema,
        }),
    })
    .use([rateLimitPolicy('auth-code-send', { limit: 5, windowMs: 60_000, by: byIpAndTarget({ ipLimit: 20 }) })])
    .skip(['auth'])
    .handler(async (c) =>
    {
        const { body } = await c.data();

        return await sendVerificationCodeService(body);
    });

/**
 * POST /_auth/codes/verify - Verify code (without creating account)
 * Validates verification code, returns a temporary token
 */
export const verifyCode = route.post('/_auth/codes/verify')
    .input({
        body: Type.Object({
            target: Type.String({
                description: 'Email address or phone number',
            }),
            targetType: TargetTypeSchema,
            code: Type.String({
                minLength: 6,
                maxLength: 6,
                pattern: '^[0-9]{6}$',
                description: '6-digit verification code',
            }),
            purpose: VerificationPurposeSchema,
        }),
    })
    .use([rateLimitPolicy('auth-code-verify', { limit: 10, windowMs: 60_000, by: byIpAndTarget({ ipLimit: 50 }) })])
    .skip(['auth'])
    .handler(async (c) =>
    {
        const { body } = await c.data();

        return await verifyCodeService(body);
    });

/**
 * POST /_auth/register - Register new user
 * Register with email/phone and password, includes public key
 *
 * No `Transactional()`: the app's password rule is asked before any
 * transaction opens, and the service opens the one that creates the account;
 * `reportDatabaseErrors()` still feeds the reconnect trigger, as it did.
 */
export const register = route.post('/_auth/register')
    .input({
        body: Type.Object({
            email: Type.Optional(EmailSchema),
            phone: Type.Optional(PhoneSchema),
            verificationToken: Type.String({
                description: 'Verification token obtained from /verify-code endpoint',
            }),
            password: PasswordSchema,
            metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown(), {
                description: 'Custom metadata passed to authRegisterEvent (e.g. referral code, UTM params)',
            })),
        }, {
            minProperties: 3, // email/phone + verificationToken + password
            description: 'Email or phone must be provided with verification token',
        }),
    })
    .interceptor({
        body: Type.Object({
            publicKey: Type.String({ description: 'Client public key' }),
            keyId: Type.String({ description: 'Key identifier' }),
            fingerprint: Type.String({ description: 'Key fingerprint' }),
            algorithm: Type.Union(KEY_ALGORITHM.map(algo => Type.Literal(algo)), { description: 'Signature algorithm' }),
            deviceName: Type.Optional(DeviceNameSchema),
            platform: Type.Optional(PlatformSchema),
        }),
    })
    .use([rateLimitPolicy('auth-register', { limit: 10, windowMs: 60_000, by: byIpAndAccount({ ipLimit: 100 }) }), reportDatabaseErrors()])
    .skip(['auth'])
    .handler(async (c) =>
    {
        const { body } = await c.data();

        return await registerService({ ...body, ...deviceProvenance(c.raw) });
    });

/**
 * POST /_auth/signup/email - Request a verified-email signup link
 *
 * Emails a one-time confirmation link. Answers identically whether or not the
 * address already has an account, so it cannot be used to probe for accounts.
 * Calling it again is the resend: it supersedes every live link for the address.
 */
export const requestSignupLink = route.post('/_auth/signup/email')
    .input({
        body: Type.Object({
            email: EmailSchema,
            returnPath: Type.Optional(Type.String({
                maxLength: 512,
                description: 'Relative path within the app to return to after signup. Absolute URLs are rejected.',
            })),
        }),
    })
    // byIpAndAccount, not byIpAndTarget: the account dimension is read from
    // `body.email`, and byIpAndTarget looks for `body.target` — which this route
    // does not have, so it would silently degrade to an IP-only limit.
    .use([rateLimitPolicy('auth-signup-link', { limit: 5, windowMs: 60_000, by: byIpAndAccount({ ipLimit: 20 }) })])
    .skip(['auth'])
    .handler(async (c) =>
    {
        const { body } = await c.data();

        if (body.returnPath !== undefined && !isSafeReturnPath(body.returnPath))
        {
            throw new ValidationError({ message: 'returnPath must be a relative path within the app' });
        }

        return await requestSignupLinkService(body);
    });

/**
 * POST /_auth/signup/email/confirm - Exchange a signup link for a setup session
 *
 * The emailed link opens an app page; that page posts the token here. The
 * response carries `setupSecret`, which the Next.js proxy interceptor moves into
 * an HttpOnly cookie and strips from the body — so it never reaches page script.
 */
export const confirmSignupLink = route.post('/_auth/signup/email/confirm')
    .input({
        body: Type.Object({
            token: Type.String({
                minLength: 16,
                maxLength: 256,
                description: 'Token from the confirmation link',
            }),
        }),
    })
    .use([rateLimitPolicy('auth-signup-confirm', { limit: 10, windowMs: 60_000 })])
    .skip(['auth'])
    .handler(async (c) =>
    {
        const { body } = await c.data();

        return await confirmSignupLinkService(body);
    });

/**
 * POST /_auth/signup/password - Set the password, which creates the account
 *
 * Authorized by the setup-session cookie, not by a session: the interceptor
 * reads that cookie into `setupSecret` and injects the device key the same way
 * it does for register. Creating the user, registering the key and marking the
 * setup session used all commit together, in the transaction the service opens
 * once the app's password rule has answered — hence no `Transactional()`, and
 * `reportDatabaseErrors()` in its place for the reconnect trigger.
 */
export const completeSignup = route.post('/_auth/signup/password')
    .input({
        body: Type.Object({
            password: PasswordSchema,
            metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown(), {
                description: 'Custom metadata passed to authRegisterEvent (e.g. referral code, UTM params)',
            })),
        }),
    })
    .interceptor({
        body: Type.Object({
            setupSecret: Type.String({ description: 'Password-setup session secret, from the HttpOnly cookie' }),
            publicKey: Type.String({ description: 'Client public key' }),
            keyId: Type.String({ description: 'Key identifier' }),
            fingerprint: Type.String({ description: 'Key fingerprint' }),
            algorithm: Type.Union(KEY_ALGORITHM.map(algo => Type.Literal(algo)), { description: 'Signature algorithm' }),
            deviceName: Type.Optional(DeviceNameSchema),
            platform: Type.Optional(PlatformSchema),
        }),
    })
    .use([rateLimitPolicy('auth-signup-password', { limit: 10, windowMs: 60_000 }), reportDatabaseErrors()])
    .skip(['auth'])
    .handler(async (c) =>
    {
        const { body } = await c.data();

        return await completeSignupService({ ...body, ...deviceProvenance(c.raw) });
    });

/**
 * POST /_auth/login - User login
 * Authenticate user with email/phone and password
 * Replaces the device's existing key only when `replacementProof` — signed by
 * that key — verifies; otherwise the key is a new device
 *
 * 202 rather than 200 when the account has a second factor and this device is
 * new to it (#95): the password was right, the key is registered and inactive,
 * and the body carries the challenge that activates it. The status is what lets
 * a proxy or a generated client tell "signed in" from "half signed in" without
 * reading the body; `mfaRequired` says the same thing inside it.
 *
 * No `Transactional()`: with the app's `signIn` guard configured a wrong
 * password is recorded, and the record has to survive the 401 that follows it.
 * The service opens its own transactions — one for a recorded failure, one
 * for the session.
 */
export const login = route.post('/_auth/login')
    .input({
        body: Type.Object({
            email: Type.Optional(EmailSchema),
            phone: Type.Optional(PhoneSchema),
            password: Type.String({
                minLength: 1,
                description: 'User password',
            }),
        }, {
            minProperties: 2, // email/phone + password
            description: 'Email or phone must be provided with password',
        }),
    })
    .interceptor({
        body: Type.Object({
            publicKey: Type.String({ description: 'Client public key' }),
            keyId: Type.String({ description: 'Key identifier' }),
            fingerprint: Type.String({ description: 'Key fingerprint' }),
            algorithm: Type.Union(KEY_ALGORITHM.map(algo => Type.Literal(algo)), { description: 'Signature algorithm' }),
            oldKeyId: Type.Optional(Type.String({ description: 'Ignored. Accepted so a client that still sends it is not refused; naming a key proves nothing — send replacementProof' })),
            replacementProof: Type.Optional(Type.String({ description: 'JWT signed by the key this one replaces (iss spfn-key-replacement, purpose key-replacement, oldKeyId, newKeyId, at most 60 s old). Without one that verifies, the sign-in is a new device' })),
            deviceName: Type.Optional(DeviceNameSchema),
            platform: Type.Optional(PlatformSchema),
        }),
    })
    .use([rateLimitPolicy('auth-login', { limit: 10, windowMs: 60_000, by: byIpAndAccount({ ipLimit: 100 }) })])
    .skip(['auth'])
    .handler(async (c) =>
    {
        const { body } = await c.data();
        const result = await loginService({ ...body, ...deviceProvenance(c.raw) });

        return result.mfaRequired ? c.accepted(result) : result;
    });

// ===== Device-code login =====
//
// A device with no key on file — a CLI, a TV, a console — parks its public key
// with `start`, shows the returned user code, and polls. The account owner reads
// that code on a device that is already signed in, checks with `info` that the
// device described is the one in front of them, and calls `approve` or `deny`.
// The next `poll` registers the parked key and answers exactly as login does.
//
// `start` and `poll` are the two unauthenticated ones, and they take plain
// `.input` bodies rather than `.interceptor` bodies: the caller is a device that
// may have no Next.js proxy in front of it, so it sends its own key material.
// A browser behind the proxy starts on `start/web` instead, whose key the proxy
// injects (#143).

/**
 * The key a device parks before anyone has agreed to it, as every parking route
 * bounds it.
 *
 * One object, spread into the mobile bodies and checked by the `/web` handlers,
 * so a bound tightened here cannot leave one caller's route behind.
 */
const DeviceKeyBodySchema = Type.Object({
    publicKey: PublicKeySchema,
    keyId: KeyIdSchema,
    fingerprint: FingerprintSchema,
    algorithm: Type.Optional(Type.Union(
        KEY_ALGORITHM.map(algo => Type.Literal(algo)),
        { description: 'Signature algorithm' },
    )),
});

/** The proxy-injected fields of the `/web` routes: the key, and a platform the handler ignores. */
const ProxyDeviceKeyBodySchema = Type.Object({
    ...DeviceKeyBodySchema.properties,
    platform: Type.Optional(PlatformSchema),
});

/**
 * The proxy's key fields of a `/web` request, held to the mobile routes' bounds.
 *
 * `.interceptor` fields reach the handler unvalidated, so this does what the
 * mobile route's `.input` does — and fails the same way: core's `Invalid request
 * body` `ValidationError`, with the offending fields. The platform is always
 * `web`, whatever the body says: these routes exist for the browser alone.
 */
function proxyDeviceKey(body: Record<string, unknown>): Static<typeof DeviceKeyBodySchema> & { platform: 'web' }
{
    const converted = Value.Convert(DeviceKeyBodySchema, body);
    const errors = [...Value.Errors(DeviceKeyBodySchema, converted)];

    if (errors.length > 0)
    {
        throw new ValidationError({
            message: 'Invalid request body',
            fields: errors.map(e => ({ path: e.path, message: e.message })),
        });
    }

    const { publicKey, keyId, fingerprint, algorithm } = converted as Static<typeof DeviceKeyBodySchema>;

    return { publicKey, keyId, fingerprint, algorithm, platform: 'web' };
}

/**
 * POST /_auth/device/start - Begin a device-code login
 *
 * Public: the whole point is that the caller has nothing to authenticate with
 * yet. Nothing is attributed to an account here — the record gains an owner only
 * when someone approves it.
 */
export const startDeviceAuth = route.post('/_auth/device/start')
    .input({
        // Bounded, unlike the interceptor bodies the authenticated enrolment
        // routes use: this is the one place key material arrives from a caller
        // with nothing to authenticate and is stored before anyone has agreed to
        // it. Validation refuses an oversize payload before it reaches a row.
        body: Type.Object({
            ...DeviceKeyBodySchema.properties,
            deviceName: Type.Optional(DeviceNameSchema),
            platform: Type.Optional(PlatformSchema),
        }),
    })
    // Per-IP, which is the policy default keying: the body names no account, and
    // there is no account to name until someone approves.
    .use([rateLimitPolicy('auth-device-start', { limit: 10, windowMs: 60_000 }), Transactional()])
    .skip(['auth'])
    .handler(async (c) =>
    {
        const { body } = await c.data();

        return await startDeviceAuthService(body);
    });

/**
 * POST /_auth/device/start/web - Begin a device-code login from a browser
 *
 * `device/start` for a page behind the Next.js proxy: the proxy makes the key,
 * injects it here, and keeps the private half until the approved poll. A route
 * of its own so that each caller's generated client says exactly what it sends —
 * the mobile route's key fields stay required. Shares `device/start`'s rate-limit
 * policy, so the pair has one budget per IP.
 */
export const startDeviceAuthWeb = route.post('/_auth/device/start/web')
    .input({
        body: Type.Object({
            deviceName: Type.Optional(DeviceNameSchema),
        }),
    })
    .interceptor({
        body: ProxyDeviceKeyBodySchema,
    })
    .use([rateLimitPolicy('auth-device-start', { limit: 10, windowMs: 60_000 }), Transactional()])
    .skip(['auth'])
    .handler(async (c) =>
    {
        const { body } = await c.data();

        return await startDeviceAuthService({ deviceName: body.deviceName, ...proxyDeviceKey(body) });
    });

/**
 * POST /_auth/device/poll - Ask whether the request has been answered
 *
 * Public, and the device code in the body is what stands in for a credential.
 * A pending answer is a normal 200 — only a refusal, an expiry or an unknown
 * code is an error, so a client can tell "keep waiting" from "stop".
 *
 * `waitMillis` makes it a long poll: a pending record holds the request until it
 * is answered or the wait runs out, capped at `deviceAuth.maxWaitMs`. A pending
 * answer takes the time already waited off `intervalMillis` — 0 after a wait at
 * least that long, so the device asks again at once. The
 * wait is `deviceAuthLongPoll()`, ahead of `Transactional()` so that nothing is
 * held while waiting and the judgement runs inside the transaction as before.
 */
export const pollDeviceAuth = route.post('/_auth/device/poll')
    .input({
        body: Type.Object({
            deviceCode: Type.String({ description: 'Device code returned by /_auth/device/start' }),
            waitMillis: Type.Optional(Type.Integer({
                minimum: 0,
                description: 'Longest to hold the request while nobody has answered; capped by the server',
            })),
        }),
    })
    .use([
        rateLimitPolicy('auth-device-poll', { limit: 30, windowMs: 60_000 }),
        deviceAuthLongPoll(),
        Transactional(),
    ])
    .skip(['auth'])
    .handler(async (c): Promise<Static<typeof DeviceAuthPollResponseSchema>> =>
    {
        const { body } = await c.data();

        // The polling device is the one being registered, so its address and
        // user agent are what the owner's device list should carry — not the
        // approving device's, which made a different request minutes ago.
        return await pollDeviceAuthService({
            deviceCode: body.deviceCode,
            ...deviceProvenance(c.raw),
            waitedMillis: Number(c.raw.get(DEVICE_AUTH_WAITED_MILLIS) ?? 0),
        });
    });

/**
 * POST /_auth/device/info - What device is asking
 *
 * Authenticated: only the account that could approve may look. The answer names
 * the waiting device so the approval screen can show it — a screen that showed
 * only the code would be asking the user to confirm a number they were just told,
 * which is how someone gets talked into approving an attacker's device.
 *
 * `Transactional()` on a route that writes nothing, to bind the read to the
 * primary. Outside a transaction the repository reads the replica, so this was
 * the only one of the five operations judging a record from a possibly older
 * snapshot than the one approve, deny and poll act on — a code that had just
 * been started could answer NotFound, and one that had just been denied could
 * still show as pending on the very screen used to decide about it.
 */
export const getDeviceAuthInfo = route.post('/_auth/device/info')
    .input({
        body: Type.Object({
            userCode: UserCodeSchema,
        }),
    })
    .use([
        rateLimitPolicy('auth-device-info', { limit: 10, windowMs: 60_000, by: byIpAndCaller({ ipLimit: 50 }) }),
        Transactional(),
    ])
    .handler(async (c) =>
    {
        const { body } = await c.data();

        return await getDeviceAuthInfoService(body);
    });

/**
 * POST /_auth/device/approve - Let the waiting device in
 *
 * The approving user is read from the session, never from the body: this call is
 * the entire authorization, so the identity it binds has to be one the caller
 * proved rather than one they named.
 *
 * Answers with the device it just let in, so a client that skipped `info` can
 * still show the user what they approved.
 *
 * An account with session binding on sends `passkeyResponse`, an assertion over
 * `session/passkey-proof/options { procedure: 'deviceApprove' }`; without it the
 * approval is refused with 403 `PASSKEY_PROOF_REQUIRED`. No `Transactional()`:
 * an assertion that does not verify spends its challenge before the refusal,
 * which a route-wide transaction would roll back (au9-N7); the service opens
 * its own.
 */
export const approveDeviceAuth = route.post('/_auth/device/approve')
    .input({
        body: Type.Object({
            userCode: UserCodeSchema,
            passkeyResponse: Type.Optional(PasskeyProofResponseSchema),
        }),
    })
    .use([
        rateLimitPolicy('auth-device-approve', { limit: 10, windowMs: 60_000, by: byIpAndCaller({ ipLimit: 50 }) }),
    ])
    .handler(async (c) =>
    {
        const { body } = await c.data();
        const { userId, keyId, credential } = getAuth(c);

        return await approveDeviceAuthService({
            userCode: body.userCode,
            userId: Number(userId),
            keyId,
            credential,
            passkeyResponse: body.passkeyResponse,
        });
    });

/**
 * POST /_auth/device/deny - Refuse the waiting device
 *
 * Binds no user. The refusal is the answer, and who was asked is not worth
 * recording once they have said no.
 */
export const denyDeviceAuth = route.post('/_auth/device/deny')
    .input({
        body: Type.Object({
            userCode: UserCodeSchema,
        }),
    })
    .use([
        rateLimitPolicy('auth-device-deny', { limit: 10, windowMs: 60_000, by: byIpAndCaller({ ipLimit: 50 }) }),
        Transactional(),
    ])
    .handler(async (c) =>
    {
        const { body } = await c.data();

        await denyDeviceAuthService(body);

        return c.noContent();
    });

// ===== Device link =====
//
// Device-code login's mirror image. A device that is already signed in — the
// issuer — calls `issue` and shows the code as text and as a QR its client draws.
// A new device with no key reads it and calls `redeem` with its public key, then
// shows the two-digit match number it gets back and polls. The issuer long-polls
// `status`, sees the device and three numbers, and calls `confirm` with the one
// on the new device's screen, or `deny`. The next `poll` registers the parked key
// under the issuer's account and answers exactly as login does.
//
// The issuer's five routes are bound to the key that signed `issue`: the
// principal's keyId, not only its account, so another device of the same account
// is answered as if the link did not exist. `redeem` and `poll` are the public
// two, with plain `.input` bodies for device-code login's reason; a browser
// behind the proxy redeems on `redeem/web`, whose key the proxy injects (#143).

/** The signed-in device calling, as a link's issuer is recorded and matched. */
function issuerOf(c: Parameters<typeof getAuth>[0]): DeviceLinkIssuer
{
    const { userId, keyId } = getAuth(c);

    return { userId: Number(userId), keyId };
}

/**
 * POST /_auth/device/link/issue - Show a code a new device can come in by
 *
 * Replaces any link the calling key still has in play: one live link per
 * issuing key.
 *
 * An account with session binding on sends `passkeyResponse`, an assertion over
 * `session/passkey-proof/options { procedure: 'linkIssue' }`; without it the
 * issue is refused with 403 `PASSKEY_PROOF_REQUIRED`. An account with a second
 * factor steps up on this device first: outside the window the issue is
 * refused with 403 `STEP_UP_REQUIRED` and writes nothing. Takes a JSON body
 * (`{}` when there is nothing to send). No `Transactional()`, for
 * `device/approve`'s reason.
 *
 * `reach` narrows the link: the key it lets in is held to that reach, for
 * `keyLifetimeMillis` (the step-up window by default, and at most), and its
 * issuer types the match number. A lifetime without a reach is 400. The answer
 * echoes both, so a client can tell a server that ignored them.
 */
export const issueDeviceLink = route.post('/_auth/device/link/issue')
    .input({
        body: Type.Object({
            passkeyResponse: Type.Optional(PasskeyProofResponseSchema),
            reach: Type.Optional(Type.Union(KEY_REACH.map(reach => Type.Literal(reach)), {
                description: 'Hold the key this link lets in to this reach, for a terminal',
            })),
            keyLifetimeMillis: Type.Optional(Type.Integer({
                minimum: 1,
                description: 'Milliseconds the narrowed key lives from its collection; only with reach. Defaults to the step-up window and is capped at it',
            })),
        }),
    })
    .use([
        rateLimitPolicy('auth-device-link-issue', { limit: 10, windowMs: 60_000, by: byIpAndCaller({ ipLimit: 50 }) }),
    ])
    .handler(async (c) =>
    {
        const { body } = await c.data();

        return await issueDeviceLinkService(issuerOf(c), {
            credential: getAuth(c).credential,
            passkeyResponse: body.passkeyResponse,
        }, narrowingOf(body));
    });

/**
 * The narrowing an issue body states, if any. A lifetime belongs to a reach:
 * stated alone it would ask for a full key with a lifetime nothing enforces.
 *
 * @throws ValidationError for `keyLifetimeMillis` without `reach`
 */
function narrowingOf(body: Partial<DeviceLinkNarrowing>): DeviceLinkNarrowing | undefined
{
    if (body.reach === undefined)
    {
        if (body.keyLifetimeMillis !== undefined)
        {
            throw new ValidationError({ message: 'keyLifetimeMillis is accepted only together with reach' });
        }

        return undefined;
    }

    return { reach: body.reach, keyLifetimeMillis: body.keyLifetimeMillis };
}

/**
 * POST /_auth/device/link/redeem - Park a new device's key on a shown code
 *
 * Public: the caller has no key yet. A code that was already redeemed, used, or
 * never issued answers the same 404, and the route is limited per IP, so the
 * code space is not something a caller can map. The body is bounded exactly as
 * `device/start`'s is, for its reason — key material stored before anyone has
 * agreed to it.
 */
export const redeemDeviceLink = route.post('/_auth/device/link/redeem')
    .input({
        body: Type.Object({
            userCode: UserCodeSchema,
            ...DeviceKeyBodySchema.properties,
            deviceName: Type.Optional(DeviceNameSchema),
            platform: Type.Optional(PlatformSchema),
        }),
    })
    .use([rateLimitPolicy('auth-device-link-redeem', { limit: 10, windowMs: 60_000 }), Transactional()])
    .skip(['auth'])
    .handler(async (c) =>
    {
        const { body } = await c.data();

        return await redeemDeviceLinkService(body);
    });

/**
 * POST /_auth/device/link/redeem/web - Park a browser's key on a shown code
 *
 * `device/link/redeem` for a page behind the Next.js proxy: the proxy makes the
 * key, injects it here, and keeps the private half until the approved poll. A
 * route of its own so that each caller's generated client says exactly what it
 * sends — the mobile route's key fields stay required. Shares
 * `device/link/redeem`'s rate-limit policy, so a second route does not double
 * the budget for guessing codes. A narrowed link's code answers 404 here: its
 * key is a terminal's, never a browser session's.
 */
export const redeemDeviceLinkWeb = route.post('/_auth/device/link/redeem/web')
    .input({
        body: Type.Object({
            userCode: UserCodeSchema,
            deviceName: Type.Optional(DeviceNameSchema),
        }),
    })
    .interceptor({
        body: ProxyDeviceKeyBodySchema,
    })
    .use([rateLimitPolicy('auth-device-link-redeem', { limit: 10, windowMs: 60_000 }), Transactional()])
    .skip(['auth'])
    .handler(async (c) =>
    {
        const { body } = await c.data();

        return await redeemDeviceLinkService({ userCode: body.userCode, deviceName: body.deviceName, ...proxyDeviceKey(body) }, 'browser');
    });

/**
 * POST /_auth/device/link/status - Where the issuer's link stands
 *
 * `waitMillis` makes it a long poll: a link still waiting on the other device —
 * not yet redeemed, or approved and not yet collected — holds the request until
 * it moves or the wait runs out, capped at `deviceAuth.maxWaitMs`.
 *
 * No `Transactional()`: it writes nothing, and every read behind it is already
 * a primary read.
 */
export const getDeviceLinkStatus = route.post('/_auth/device/link/status')
    .input({
        body: Type.Object({
            linkId: LinkIdSchema,
            waitMillis: Type.Optional(Type.Integer({
                minimum: 0,
                description: 'Longest to hold the request while the link waits on the other device; capped by the server',
            })),
        }),
    })
    .use([
        rateLimitPolicy('auth-device-link-status', { limit: 30, windowMs: 60_000, by: byIpAndCaller({ ipLimit: 150 }) }),
        deviceLinkStatusLongPoll(),
    ])
    .handler(async (c) =>
    {
        const { body } = await c.data();

        return await getDeviceLinkStatusService({ linkId: body.linkId, issuer: issuerOf(c) });
    });

/**
 * POST /_auth/device/link/confirm - Pick the number the new device shows
 *
 * The right number approves the link; any other denies it and answers
 * `DeviceLinkWrongMatchError`, with no second pick. On a narrowed link
 * (`match: 'typed'`) `choice` is the number the issuer typed. An account with a second
 * factor is asked its step-up again before the pick is judged: outside the
 * window the answer is 403 `STEP_UP_REQUIRED`, the link stays `redeemed`, and
 * the same number confirms after a step-up. Not `Transactional()`, on purpose:
 * the wrong-number denial has to commit even though the request fails, and each
 * outcome is one conditional statement that needs no transaction to be atomic.
 */
export const confirmDeviceLink = route.post('/_auth/device/link/confirm')
    .input({
        body: Type.Object({
            linkId: LinkIdSchema,
            choice: MatchChoiceSchema,
        }),
    })
    .use([
        rateLimitPolicy('auth-device-link-confirm', { limit: 10, windowMs: 60_000, by: byIpAndCaller({ ipLimit: 50 }) }),
    ])
    .handler(async (c) =>
    {
        const { body } = await c.data();

        return await confirmDeviceLinkService({
            linkId: body.linkId,
            choice: body.choice,
            issuer: issuerOf(c),
            credential: getAuth(c).credential,
        });
    });

/** POST /_auth/device/link/deny - Refuse the device that redeemed the code */
export const denyDeviceLink = route.post('/_auth/device/link/deny')
    .input({
        body: Type.Object({
            linkId: LinkIdSchema,
        }),
    })
    .use([
        rateLimitPolicy('auth-device-link-deny', { limit: 10, windowMs: 60_000, by: byIpAndCaller({ ipLimit: 50 }) }),
        Transactional(),
    ])
    .handler(async (c) =>
    {
        const { body } = await c.data();

        return await denyDeviceLinkService({ linkId: body.linkId, issuer: issuerOf(c) });
    });

/** POST /_auth/device/link/cancel - Close the link before its key is collected */
export const cancelDeviceLink = route.post('/_auth/device/link/cancel')
    .input({
        body: Type.Object({
            linkId: LinkIdSchema,
        }),
    })
    .use([
        rateLimitPolicy('auth-device-link-cancel', { limit: 10, windowMs: 60_000, by: byIpAndCaller({ ipLimit: 50 }) }),
        Transactional(),
    ])
    .handler(async (c) =>
    {
        const { body } = await c.data();

        return await cancelDeviceLinkService({ linkId: body.linkId, issuer: issuerOf(c) });
    });

/**
 * POST /_auth/device/link/poll - Ask whether the issuer has picked
 *
 * `device/poll` for a link: public, the device code standing in for a
 * credential, a pending answer a normal 200, and the approved answer the login
 * itself, in the same shape. `waitMillis` long-polls exactly as it does there.
 */
export const pollDeviceLink = route.post('/_auth/device/link/poll')
    .input({
        body: Type.Object({
            deviceCode: Type.String({ description: 'Device code returned by /_auth/device/link/redeem' }),
            waitMillis: Type.Optional(Type.Integer({
                minimum: 0,
                description: 'Longest to hold the request while the issuer has not picked; capped by the server',
            })),
        }),
    })
    .use([
        rateLimitPolicy('auth-device-link-poll', { limit: 30, windowMs: 60_000 }),
        deviceLinkPollLongPoll(),
        Transactional(),
    ])
    .skip(['auth'])
    .handler(async (c): Promise<Static<typeof DeviceAuthPollResponseSchema>> =>
    {
        const { body } = await c.data();

        return await pollDeviceLinkService({
            deviceCode: body.deviceCode,
            ...deviceProvenance(c.raw),
            waitedMillis: Number(c.raw.get(DEVICE_LINK_WAITED_MILLIS) ?? 0),
        });
    });

/**
 * GET /_auth/device/link/terminal - Where a terminal sends its operator
 *
 * A terminal cannot do an administrator's second step, so it comes in by a
 * narrowed link issued from a page of the app — and has to learn that page
 * before any code exists. `{ offered: true, pageUrl, reach, maxKeyLifetimeMillis }`
 * when the app declares the page (`SPFN_AUTH_TERMINAL_LINK_PATH`),
 * `{ offered: false }` when it does not. `pageUrl` is built on the configured
 * app URL, never on the request's `Host` or `X-Forwarded-Host`, which the
 * caller writes. Public, as `GET /_auth/channels` is: the application's
 * configuration, the same for every caller, saying nothing about any account.
 */
export const getDeviceLinkTerminal = route.get('/_auth/device/link/terminal')
    .skip(['auth'])
    .handler(async () => terminalLinkPage());

// ===== Authenticated Routes Below =====

/**
 * POST /_auth/logout - Logout user
 * Revokes current key. Authenticated as any route is, and besides that a bound
 * session's key that has expired but is still inside its renewal grace
 * (`authenticateForSignOut`) — it is revoked like any other, rather than left
 * renewable by whoever holds that browser. The key is the one the request
 * signs with (`signingKeyOf`): an application profile holds none, so its
 * logout revokes no device key, whatever key id its verifier reported.
 */
export const logout = route.post('/_auth/logout')
    .use([authenticateForSignOut])
    .handler(async (c) =>
    {
        const { userId, credential } = getAuth(c);
        await logoutService({ userId: Number(userId), keyId: signingKeyOf(credential) });

        return c.noContent();
    });

/**
 * POST /_auth/keys/rotate - Rotate key
 * Replace current key with new one (requires authentication)
 *
 * The current key is the one the request signs with (`signingKeyOf`). An
 * application profile holds none, so it has nothing to rotate and is refused
 * as a key no longer live is — never by retiring a device key that carries the
 * key id its verifier reported.
 */
export const rotateKey = route.post('/_auth/keys/rotate')
    .interceptor({
        body: Type.Object({
            publicKey: Type.String({ description: 'New public key' }),
            keyId: Type.String({ description: 'New key identifier' }),
            fingerprint: Type.String({ description: 'New key fingerprint' }),
            algorithm: Type.Union(KEY_ALGORITHM.map(algo => Type.Literal(algo)), { description: 'Signature algorithm' }),
            deviceName: Type.Optional(DeviceNameSchema),
            platform: Type.Optional(PlatformSchema),
        }),
    })
    .use([Transactional()])
    .handler(async (c) =>
    {
        const { body } = await c.data();
        const { userId, credential } = getAuth(c);

        return await rotateKeyService({
            userId: Number(userId),
            oldKeyId: signingKeyOf(credential),
            newKeyId: body.keyId,
            newPublicKey: body.publicKey,
            fingerprint: body.fingerprint,
            algorithm: body.algorithm,
            deviceName: body.deviceName,
            platform: body.platform,
            webProxy: deviceProvenance(c.raw).webProxy,
        });
    });

/**
 * POST /_auth/keys/list - List the caller's registered devices
 *
 * POST rather than GET, and the identifier in the body rather than the path, because
 * clientProofV1 signs the request body: a GET has no body to sign, and a value in the
 * path has no canonicalization rule the way the body does (`canonical-json`), so client
 * and server could disagree on the signed string over percent-encoding alone. Every
 * operation in the mobile contract is shaped this way.
 *
 * The public key itself never leaves the server and the fingerprint is truncated: the
 * list exists to recognise a device and point at it, and neither value serves that.
 */
export const listKeys = route.post('/_auth/keys/list')
    .input({
        body: Type.Object({
            includeRevoked: Type.Optional(Type.Boolean({
                description: 'Also return keys already revoked, for reviewing what was cut off. Default false.',
            })),
        }),
    })
    .handler(async (c) =>
    {
        const { body } = await c.data();
        const { userId } = getAuth(c);

        return { keys: await listKeysService({ userId: Number(userId), includeRevoked: body.includeRevoked }) };
    });

/**
 * POST /_auth/keys/revoke - Sign one device out
 *
 * Revoking the key the request itself is signed with is allowed — it is this device's
 * own sign-out, which `POST /_auth/logout` already does. The response says which
 * happened so a client can tell "that other phone is gone" from "I just signed myself out".
 */
export const revokeKey = route.post('/_auth/keys/revoke')
    .input({
        body: Type.Object({
            keyId: Type.String({ description: 'Key to revoke — must belong to the caller' }),
        }),
    })
    .use([Transactional()])
    .handler(async (c) =>
    {
        const { body } = await c.data();
        const { userId, keyId: currentKeyId } = getAuth(c);

        const revoked = await revokeKeyService({
            userId: Number(userId),
            keyId: body.keyId,
            reason: 'Revoked by user',
        });

        if (!revoked)
        {
            throw new KeyNotFoundError();
        }

        return { keyId: body.keyId, selfRevoked: body.keyId === currentKeyId };
    });

/**
 * POST /_auth/keys/revoke-all - Sign every device out
 *
 * Spares the calling device by default, so this is "sign out my other devices".
 * `includeCurrent: true` is the full sign-out. `PUT /_auth/password` follows
 * the same rule. The calling device is the key the request signs with, never
 * `getAuth(c).keyId`: an application profile holds no device key and spares
 * none.
 */
export const revokeAllKeys = route.post('/_auth/keys/revoke-all')
    .input({
        body: Type.Object({
            includeCurrent: Type.Optional(Type.Boolean({
                description: 'Also revoke the key this request is signed with. Default false.',
            })),
        }),
    })
    .use([Transactional()])
    .handler(async (c) =>
    {
        const { body } = await c.data();
        const { userId, credential } = getAuth(c);

        return await revokeAllKeysService({
            userId: Number(userId),
            credential,
            includeCurrent: body.includeCurrent,
            reason: 'Revoked by user',
        });
    });

/**
 * PUT /_auth/password - Change user password
 * Allows authenticated users to change their password
 * Requires current password for verification
 *
 * Every other session ends with the change; the one making it stays, moved into
 * the new key generation, unless `includeCurrent: true` (the rule `revoke-all`
 * follows).
 *
 * An account with no password that has session binding on sets its first one
 * only with `passkeyResponse`, an assertion over
 * `session/passkey-proof/options { procedure: 'passwordSet' }`; without it,
 * 403 `PASSKEY_PROOF_REQUIRED`. The assertion is checked here, before the
 * service's transaction, so one that does not verify spends its challenge.
 */
export const changePassword = route.put('/_auth/password')
    .input({
        body: Type.Object({
            currentPassword: Type.Optional(Type.String({
                minLength: 1,
                description: 'Current password for verification (required when changing existing password)',
            })),
            newPassword: PasswordSchema,
            passkeyResponse: Type.Optional(PasskeyProofResponseSchema),
            includeCurrent: Type.Optional(Type.Boolean({
                description: 'Also revoke the key this request is signed with. Default false: every other session ends, this one stays.',
            })),
        }),
    })
    .use([rateLimitPolicy('auth-password-change', { limit: 10, windowMs: 60_000 })])
    .handler(async (c) =>
    {
        const { body } = await c.data();
        const user = getUser(c);
        const { credential } = getAuth(c);

        await changePasswordService({
            userId: user.id,
            credential,
            currentPassword: body.currentPassword,
            newPassword: body.newPassword,
            passwordHash: user.passwordHash || undefined,
            passkeyProof: await checkPasskeyProof({
                userId: user.id,
                credential,
                procedure: 'passwordSet',
                response: body.passkeyResponse,
            }),
            includeCurrent: body.includeCurrent,
        });

        return c.noContent();
    });

/**
 * GET /_auth/session - Get authentication session
 * Returns authentication and authorization information including:
 * - Minimal user info (id, email, verification status)
 * - Role
 * - Permissions
 *
 * Lightweight endpoint for auth checks and guards
 * Does not include profile data
 *
 * `passwordChangeRequired` is the account row admission read on the primary to
 * admit this request, as `oauthFinalize` reports it: an app drives its change
 * page from this read, and a lagging replica would still answer `true` for a
 * session the change has already freed (#362).
 *
 * Requires authentication
 */
export const getAuthSession = route.get('/_auth/session')
    .handler(async (c) =>
    {
        const { userId, user } = getAuth(c);

        return {
            ...await getAuthSessionService(userId),
            passwordChangeRequired: user.passwordChangeRequired,
        };
    });

/**
 * GET /_auth/channels - Which channels this application offers
 *
 * One boolean per channel of `createAuthLifecycle({ channels })`, so a sign-in
 * page draws only the doors that open — no passkey button that would answer
 * 404 `CHANNEL_DISABLED`. Public, as `GET /_auth/oauth/providers` is: it is
 * the application's configuration, the same for every caller, and says
 * nothing about any account.
 */
export const getAuthChannels = route.get('/_auth/channels')
    .skip(['auth'])
    .handler(async () => channelStates());

/**
 * POST /_auth/tokens - Issue a one-time token
 * Returns a single-use token for direct API access (file uploads, SSE, etc.),
 * bound to the device key this request was signed with — refused once that key
 * is revoked. A principal that signed with no device key (an app's own auth
 * profile) is refused 403: there is no key to bind the token to.
 *
 * Requires authentication
 */
export const issueOneTimeToken = route.post('/_auth/tokens')
    .handler(async (c) =>
    {
        const { userId, credential } = getAuth(c);

        return await issueOneTimeTokenService(userId, signingKeyOf(credential));
    });

// Export router
export const authRouter = defineRouter({
    sendVerificationCode: sendVerificationCode,
    verifyCode: verifyCode,
    register: register,
    login: login,
    startDeviceAuth: startDeviceAuth,
    startDeviceAuthWeb: startDeviceAuthWeb,
    pollDeviceAuth: pollDeviceAuth,
    getDeviceAuthInfo: getDeviceAuthInfo,
    approveDeviceAuth: approveDeviceAuth,
    denyDeviceAuth: denyDeviceAuth,
    issueDeviceLink: issueDeviceLink,
    redeemDeviceLink: redeemDeviceLink,
    redeemDeviceLinkWeb: redeemDeviceLinkWeb,
    getDeviceLinkStatus: getDeviceLinkStatus,
    confirmDeviceLink: confirmDeviceLink,
    denyDeviceLink: denyDeviceLink,
    cancelDeviceLink: cancelDeviceLink,
    pollDeviceLink: pollDeviceLink,
    getDeviceLinkTerminal: getDeviceLinkTerminal,
    logout: logout,
    rotateKey: rotateKey,
    listKeys: listKeys,
    revokeKey: revokeKey,
    revokeAllKeys: revokeAllKeys,
    changePassword: changePassword,
    getAuthSession: getAuthSession,
    issueOneTimeToken: issueOneTimeToken,
});
