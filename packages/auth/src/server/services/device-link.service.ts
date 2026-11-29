/**
 * @spfn/auth - Device Link Service
 *
 * Device link: the mirror image of device-code login. A device that is already
 * signed in (the issuer) asks for a short code and shows it; a new device with no
 * key on file reads it, redeems it with its public key, and shows a two-digit
 * match number; the issuer is shown the device and three numbers, and picks the
 * one on the new device's screen. The new device's next poll registers its key
 * under the issuer's account and answers exactly what `loginService` answers —
 * the same completion device-code login uses, so the two are indistinguishable.
 *
 * | state ↓ op → | redeem | status | confirm | deny | cancel | poll |
 * | --- | --- | --- | --- | --- | --- | --- |
 * | issued | device parked, → redeemed | issued | NotRedeemed | NotRedeemed | → expired | — |
 * | redeemed | NotFound | device + choices | match: → approved; else → denied (wrong_match), WrongMatch | → denied (refused) | → expired | pending |
 * | approved | NotFound | approved | AlreadyHandled | AlreadyHandled | → expired | key registered, → consumed |
 * | denied (wrong_match) | NotFound | denied | AlreadyHandled | AlreadyHandled | AlreadyHandled | WrongMatch |
 * | denied (refused, or no reason) | NotFound | denied | AlreadyHandled | AlreadyHandled | AlreadyHandled | Denied |
 * | consumed | NotFound | consumed | AlreadyHandled | AlreadyHandled | AlreadyHandled | NotFound |
 * | dead | Expired | Expired | Expired | Expired | Expired | Expired |
 * | unknown | NotFound | NotFound | NotFound | NotFound | NotFound | NotFound |
 *
 * "Dead" is a link past its TTL, one its issuer cancelled or replaced or a global
 * revocation expired (status `expired`), and one whose issuing key has since been
 * revoked or run out — whatever state it was in. Expiry outranks state, with one
 * exception on the new device's side, for device-code login's reason: a spent
 * link answers redeem and poll as unknown even once its TTL has run out.
 *
 * The two ways a link ends `denied` answer the issuer alike and the new device
 * apart: the issuer already heard WrongMatch from its own confirm, while the new
 * device would otherwise say "refused" to a person whose issuer pressed the
 * wrong number. A row denied before `deniedReason` existed reads as a refusal.
 *
 * Status, confirm, deny and cancel belong to the issuing key alone. A link
 * another key issued — another account's, or another device of the same
 * account's — answers NotFound to them before anything else is judged, so a
 * device that did not issue a link cannot learn it exists.
 *
 * Both parties can long-poll: the issuer's `status` while the link waits on the
 * new device (issued, or approved and not yet collected), the new device's `poll`
 * while it waits on the issuer (redeemed). The waits run before the routes'
 * transactions open, as device-code login's does, and every transition wakes
 * both after commit.
 *
 * A link may be narrowed by its issuer (`DeviceLinkNarrowing`): the key it lets
 * in is held to a reach (`KEY_REACH`) for at most the step-up window, carries
 * a copy of the issuing key's step-up record, and is confirmed by typing the
 * match number rather than tapping one of three (`match: 'typed'`) — the
 * terminal's door. Only a direct client redeems one: `redeem/web` answers its
 * code as unknown.
 *
 * Nothing here logs a user code, a device code, a match number or a key.
 */

import { randomUUID } from 'node:crypto';

import { ValidationError } from '@spfn/core/errors';
import {
    DeviceLinkAlreadyHandledError,
    DeviceLinkDeniedError,
    DeviceLinkExpiredError,
    DeviceLinkNotFoundError,
    DeviceLinkNotRedeemedError,
    DeviceLinkWrongMatchError,
    InvalidKeyFingerprintError,
} from '@spfn/auth/errors';
import { getShutdownManager } from '@spfn/core/server';
import { runInTransaction } from '@spfn/core/db';

import { deviceLinksRepository, mfaVerificationsRepository, usersRepository, type DeviceLinkRecord } from '../repositories';
import type { DeviceLink, DeviceLinkDeniedReason, DeviceLinkStatus } from '../entities/device-links';
import { type KeyAlgorithmType, type KeyPlatformType, type KeyReach } from '../types';
import { getMfaConfig } from '../lib/config';
import { getDeviceAuthConfig } from '../lib/device-auth-config';
import { getDeviceLinkConfig } from '../lib/device-link-config';
import { generateChoices, generateMatchNumber } from '../lib/device-link-match';
import { holdDeviceLinkWait, waitForDeviceLinkMove, waitingOnDeviceLink } from '../lib/device-link-waiters';
import type { DeviceProvenance } from '../lib/device-provenance';
import type { StartingCredential } from '../lib/deferred-stamp';
import { assertKeyMatchesAlgorithm, verifyKeyFingerprint } from '../helpers/jwt';
import {
    formatUserCode,
    generateDeviceCode,
    generateUserCode,
    hashDeviceCode,
    normalizeUserCode,
} from '../lib/device-code';
import { DEFAULT_KEY_ALGORITHM, KEY_FINGERPRINT_PREFIX_LENGTH, type KeyNarrowing } from './key.service';
import { completeDeviceLogin, type ParkedDeviceKey, type PollDeviceAuthResult } from './device-auth.service';
import type { PrincipalCredential } from './admission.service';
import { assertPasskeyProven } from '../lib/passkey-proof';
import { checkPasskeyProof } from './passkey.service';
import { assertStepUp } from './mfa.service';

/** The signed-in device a link belongs to, read from the request's principal. Never from a body. */
export interface DeviceLinkIssuer
{
    userId: number;
    /** The key that signed the request. */
    keyId: string;
}

/** What an issue request proves beyond its signature: a passkey, when the account is bound. */
export interface DeviceLinkIssueProof
{
    /** The credential the issue was signed with (`getAuth(c).credential`): a passkey proof is stamped with it. */
    credential: PrincipalCredential;
    /**
     * A passkey assertion made for this procedure (`linkIssue`), which an
     * account with session binding on must send (`assertPasskeyProven`).
     */
    passkeyResponse?: unknown;
}

/**
 * What an issuer states about the key its link lets in: held to `reach`, and
 * living `keyLifetimeMillis` from its collection rather than a full key's 90
 * days. Stated by the signed-in issuer alone — the redeeming device states
 * nothing, and device-code login has no way to ask for it.
 */
export interface DeviceLinkNarrowing
{
    reach: KeyReach;
    /**
     * Milliseconds the key lives from its collection: a whole number above 0.
     * Defaults to the step-up window (`SPFN_AUTH_MFA_STEP_UP_MINUTES`) and is
     * capped at it, so the key never outlives the window it carries.
     */
    keyLifetimeMillis?: number;
}

/** The narrowing a link answers with: absent on an ordinary link. */
export interface DeviceLinkNarrowingEcho
{
    reach?: KeyReach;
    /** The lifetime as stored — after the cap. */
    keyLifetimeMillis?: number;
}

export interface IssueDeviceLinkResult extends DeviceLinkNarrowingEcho
{
    /** The issuer's handle on the link, for status, confirm, deny and cancel. */
    linkId: string;

    /** `XXXX-XXXX`, for the issuer's screen — as text and in the QR the client draws. */
    userCode: string;

    /** For the countdown on the issuer's screen. Display only; the server decides by its own clock. */
    expiresAtMillis: number;
}

export interface RedeemDeviceLinkParams
{
    userCode: string;
    publicKey: string;
    keyId: string;
    fingerprint: string;
    algorithm?: KeyAlgorithmType;
    /** Device label shown to the issuer. Display only — nothing is authorized by it. */
    deviceName?: string;
    platform?: KeyPlatformType;
}

/**
 * Which route a redeem came through: a direct client's (`device/link/redeem`),
 * or a browser's behind the Next.js proxy (`device/link/redeem/web`). Decided by
 * the route, never by the `platform` the caller declares — that is display only.
 */
export type DeviceLinkRedeemDoor = 'direct' | 'browser';

export interface RedeemDeviceLinkResult extends DeviceLinkNarrowingEcho
{
    /** Returned once. The new device polls with it; the server stores only its hash. */
    deviceCode: string;

    /** The number the new device shows, 10–99, for the issuer to pick out of three — or, on a narrowed link, to type. */
    matchNumber: number;

    expiresAtMillis: number;

    /** Milliseconds the new device should wait between polls. */
    intervalMillis: number;
}

export interface DeviceLinkParams
{
    linkId: string;
    issuer: DeviceLinkIssuer;
}

export interface ConfirmDeviceLinkParams extends DeviceLinkParams
{
    /** The number the issuer picked. */
    choice: number;
    /**
     * The credential the confirm was signed with (`getAuth(c).credential`).
     * Taken from the request, never rebuilt from `issuer.keyId`: the step-up
     * window it is judged by is per credential (`assertStepUp`).
     */
    credential: PrincipalCredential;
}

/**
 * How the issuer gives the match number back: by tapping one of three
 * (`choices`), or, on a narrowed link, by typing it (`typed`) — one in 90 for
 * someone who does not look at the device, where three to tap is one in three.
 */
export type DeviceLinkMatch = 'choices' | 'typed';

/**
 * The issuer's view of its link, which every issuer operation answers with.
 *
 * The device fields appear once a device has redeemed the code; `choices` only
 * while an ordinary link waits on the issuer's pick (`redeemed`), since that is
 * the only moment a number means anything — and never on a narrowed one, which
 * draws none. `expired` is only ever cancel's answer: a link that is dead when
 * it is asked about answers `DeviceLinkExpiredError`.
 */
export interface DeviceLinkStatusResult extends DeviceLinkNarrowingEcho
{
    status: DeviceLinkStatus;
    match: DeviceLinkMatch;
    expiresAtMillis: number;
    deviceName?: string;
    platform?: KeyPlatformType;
    /** First bytes of the redeeming key's fingerprint, as the device list truncates it. */
    fingerprintPrefix?: string;
    redeemedAtMillis?: number;
    /** The match and two decoys, in the order drawn at redeem. */
    choices?: number[];
}

export interface PollDeviceLinkParams extends DeviceProvenance
{
    deviceCode: string;
    /** How long this request already waited on the server, from the long-poll middleware. */
    waitedMillis?: number;
}

export interface WaitForDeviceLinkStatusParams extends DeviceLinkParams
{
    /** Longest the issuer is willing to wait, in milliseconds. Capped at `deviceAuth.maxWaitMs`. */
    waitMillis: number;
    signal?: AbortSignal;
}

export interface WaitForDeviceLinkAnswerParams
{
    deviceCode: string;
    /** Longest the new device is willing to wait, in milliseconds. Capped at `deviceAuth.maxWaitMs`. */
    waitMillis: number;
    signal?: AbortSignal;
}

/** How many times a colliding user code is redrawn — see `device-auth.service.ts`. */
const USER_CODE_ATTEMPTS = 3;

/** How often a waiting request re-reads its link on its own — see `device-auth.service.ts`. */
const WAIT_RECHECK_MS = 1000;

/**
 * How many requests may wait on one link at once, the issuer's and the new
 * device's together: one each, and one more for a retry overlapping its own
 * timed-out request. Past this a request is answered at once instead of waiting.
 */
const MAX_WAITERS_PER_RECORD = 3;

/**
 * Whether a link can no longer be acted on, whatever its status says: past its
 * TTL, abandoned by its issuer, or issued by a key that can no longer sign.
 *
 * Judged on every call rather than written at the moment it happens — a revoked
 * key or a passed TTL expires every link it touches without anything having to
 * find those links first.
 */
function isDead(record: DeviceLinkRecord): boolean
{
    return record.status === 'expired'
        || record.expiresAt.getTime() <= Date.now()
        || !record.issuerKeyLive;
}

/**
 * The new device's gate, for redeem and poll: unknown and spent answer alike,
 * and before expiry, so a spent code never reads out that it was once real.
 */
function assertReachable(record: DeviceLinkRecord | null): DeviceLinkRecord
{
    if (!record || record.status === 'consumed')
    {
        throw new DeviceLinkNotFoundError();
    }

    if (isDead(record))
    {
        throw new DeviceLinkExpiredError();
    }

    return record;
}

/**
 * The issuer's gate, for status, confirm, deny and cancel: a link another key
 * issued is unknown to this caller, and that is decided before anything else.
 */
function assertIssuedBy(record: DeviceLinkRecord | null, issuer: DeviceLinkIssuer): DeviceLinkRecord
{
    if (!record || record.issuerUserId !== issuer.userId || record.issuerKeyId !== issuer.keyId)
    {
        throw new DeviceLinkNotFoundError();
    }

    if (isDead(record))
    {
        throw new DeviceLinkExpiredError();
    }

    return record;
}

/**
 * Explain a conditional transition that moved nothing, from the row still there
 * — `refuseMissedTransition` in `device-auth.service.ts`, with the issuing key
 * among the things the database may have refused on.
 *
 * @param moved the refusal owed when the link turns out to have moved on
 */
function refuseMissedTransition(record: DeviceLinkRecord | null, from: DeviceLinkStatus, moved: () => Error): never
{
    if (!record || record.status === 'consumed')
    {
        throw new DeviceLinkNotFoundError();
    }

    if (record.status === from || isDead(record))
    {
        throw new DeviceLinkExpiredError();
    }

    throw moved();
}

/** Confirm and deny refuse a link the issuer has already decided, the same way. */
function assertAwaitingDecision(record: DeviceLinkRecord): void
{
    if (record.status === 'issued')
    {
        throw new DeviceLinkNotRedeemedError();
    }

    if (record.status !== 'redeemed')
    {
        throw new DeviceLinkAlreadyHandledError();
    }
}

function describeLink(record: DeviceLink): DeviceLinkStatusResult
{
    return {
        status: record.status,
        match: record.reach ? 'typed' : 'choices',
        expiresAtMillis: record.expiresAt.getTime(),
        ...narrowingEcho(record),
        ...describeDevice(record),
        ...(record.status === 'redeemed' && record.choices ? { choices: record.choices } : {}),
    };
}

/** A narrowed link's reach and key lifetime, for every answer that names the link; nothing for an ordinary one. */
function narrowingEcho(record: Pick<DeviceLink, 'reach' | 'keyLifetimeMs'>): DeviceLinkNarrowingEcho
{
    return record.reach && record.keyLifetimeMs !== null
        ? { reach: record.reach, keyLifetimeMillis: record.keyLifetimeMs }
        : {};
}

function describeDevice(record: DeviceLink): Partial<DeviceLinkStatusResult>
{
    if (!record.redeemedAt || !record.fingerprint)
    {
        return {};
    }

    return {
        deviceName: record.deviceName ?? undefined,
        platform: record.platform ?? undefined,
        fingerprintPrefix: record.fingerprint.slice(0, KEY_FINGERPRINT_PREFIX_LENGTH),
        redeemedAtMillis: record.redeemedAt.getTime(),
    };
}

/**
 * Issue a link from the signed-in device that asked, replacing any link that
 * device still has in play — one live link per issuing key, so a screen that was
 * closed without cancelling leaves nothing behind that a later redeem could use.
 *
 * An account with session binding on issues only with a passkey assertion made
 * for it (`passkey-proof.service`): the redeeming device's key is an ordinary
 * 90-day key, which a copied bound session must not be able to mint for
 * itself. The assertion is checked first, outside any transaction (a failed
 * one spends its challenge), and spent under the account lock with the write.
 *
 * An enrolled issuer proves its second factor on this device first
 * (`assertStepUp`, a no-op for an unenrolled account): the link lets a device
 * in with no challenge of its own, and that exemption holds only because the
 * issuer proved a listed factor here (#528). Judged under the lock and before
 * the passkey proof is spent and the issuer's earlier link expired, so a
 * refusal writes nothing.
 *
 * A `narrowing` holds the key the link lets in to a reach, for a lifetime
 * capped at the step-up window: its collection carries the issuing key's
 * step-up record over to it (`judgeLinkPoll`), and a window is all that record
 * is worth. The answer echoes the narrowing as stored, so a client can tell a
 * server that narrows from one that ignored the field.
 *
 * @throws ValidationError when `narrowing.keyLifetimeMillis` is not a whole number above 0
 * @throws StepUpRequiredError when the issuer is enrolled and this device has not stepped up recently
 * @throws PasskeyProofRequiredError when the account is bound and no proof holds
 */
export async function issueDeviceLinkService(
    issuer: DeviceLinkIssuer,
    proof: DeviceLinkIssueProof,
    narrowing?: DeviceLinkNarrowing,
): Promise<IssueDeviceLinkResult>
{
    const keyNarrowing = cappedNarrowing(narrowing);
    const passkeyProof = await checkPasskeyProof({
        userId: issuer.userId,
        credential: proof.credential,
        procedure: 'linkIssue',
        response: proof.passkeyResponse,
    });

    // The issuer's account lock (`usersRepository.lockAccount`) first, as every
    // writer of its credential state takes it: this transaction holds it
    // through the insert, so a second issue from the same key waits here and
    // then expires the link this one inserts, and a password change or a
    // revoke-all that expires links and revokes keys queues on the same row.
    return await runInTransaction(async () =>
    {
        const account = await usersRepository.lockAccount(issuer.userId);
        await assertStepUp({ userId: issuer.userId, credential: proof.credential });
        await assertPasskeyProven(account, passkeyProof, 'linkIssue');

        return await insertLink(issuer, keyNarrowing);
    }, { context: 'auth:device-link-issue' });
}

/**
 * The narrowing as the link stores it: the lifetime defaulted to the step-up
 * window and capped at it.
 *
 * @throws ValidationError when a stated lifetime is not a whole number above 0
 */
function cappedNarrowing(narrowing: DeviceLinkNarrowing | undefined): KeyNarrowing | null
{
    if (!narrowing)
    {
        return null;
    }

    const window = getMfaConfig().stepUpWindowMs;
    const stated = narrowing.keyLifetimeMillis ?? window;

    if (!Number.isSafeInteger(stated) || stated <= 0)
    {
        throw new ValidationError({ message: 'keyLifetimeMillis must be a whole number of milliseconds above 0' });
    }

    return { reach: narrowing.reach, lifetimeMs: Math.min(stated, window) };
}

/** Expire the issuing key's live link and insert a new one, under the account lock. */
async function insertLink(issuer: DeviceLinkIssuer, narrowing: KeyNarrowing | null): Promise<IssueDeviceLinkResult>
{
    await deviceLinksRepository.expireLiveByIssuerKey(issuer.userId, issuer.keyId);

    const expiresAt = new Date(Date.now() + getDeviceLinkConfig().ttlMs);

    for (let attempt = 0; attempt < USER_CODE_ATTEMPTS; attempt++)
    {
        const record = await deviceLinksRepository.create({
            linkId: randomUUID(),
            userCode: generateUserCode(),
            issuerUserId: issuer.userId,
            issuerKeyId: issuer.keyId,
            expiresAt,
            reach: narrowing?.reach ?? null,
            keyLifetimeMs: narrowing?.lifetimeMs ?? null,
        });

        // null means the user code was already taken — redraw and retry.
        if (record)
        {
            return {
                linkId: record.linkId,
                userCode: formatUserCode(record.userCode),
                expiresAtMillis: expiresAt.getTime(),
                ...narrowingEcho(record),
            };
        }
    }

    throw new Error(
        `Could not allocate a unique device link code in ${USER_CODE_ATTEMPTS} attempts. `
        + 'Check the code generator and the user_code unique index.',
    );
}

/**
 * Park a new device's key on the link its code names, and hand back what that
 * device shows and polls with.
 *
 * Public by definition: the caller has no key yet. The code is the only thing it
 * holds, so every refusal that could tell a guesser the code was real — someone
 * redeemed it first, it was already used — is the same NotFound as a code never
 * issued. Only a code that died of age answers Expired, as the state table asks.
 *
 * A narrowed link is a direct client's: through `redeem/web` (`door:
 * 'browser'`) its code is NotFound too, so no browser session ever holds a key
 * held to a reach. Its answer echoes the narrowing, and its issuer is drawn no
 * choices — the number is typed.
 *
 * @param door the route the redeem came through — never the caller's `platform`
 */
export async function redeemDeviceLinkService(
    params: RedeemDeviceLinkParams,
    door: DeviceLinkRedeemDoor = 'direct',
): Promise<RedeemDeviceLinkResult>
{
    return await runInTransaction(
        () => parkKey(params, door),
        { context: 'auth:device-link-redeem' },
    );
}

/** The redeem, run in `redeemDeviceLinkService`'s transaction. */
async function parkKey(params: RedeemDeviceLinkParams, door: DeviceLinkRedeemDoor): Promise<RedeemDeviceLinkResult>
{
    // Checked now, as `startDeviceAuthService` does: the fingerprint prefix is
    // what the issuer recognises the device by, and a key that cannot sign for
    // its declared algorithm must not reach the issuer's screen at all.
    if (!verifyKeyFingerprint(params.publicKey, params.fingerprint))
    {
        throw new InvalidKeyFingerprintError();
    }

    const algorithm = params.algorithm ?? DEFAULT_KEY_ALGORITHM;

    assertKeyMatchesAlgorithm(params.publicKey, algorithm);

    const userCode = normalizeUserCode(params.userCode);
    const found = assertReachable(await deviceLinksRepository.findByUserCode(userCode));

    // The issuer's account lock, and the link read again under it: the redeem
    // parks a key on the issuer's credential state.
    await usersRepository.lockAccount(found.issuerUserId);
    const record = assertReachable(await deviceLinksRepository.findByUserCode(userCode));

    if (record.status !== 'issued' || record.issuerUserId !== found.issuerUserId || (record.reach && door === 'browser'))
    {
        throw new DeviceLinkNotFoundError();
    }

    const deviceCode = generateDeviceCode();
    const matchNumber = generateMatchNumber();

    // From `issued` only, with the TTL and the issuing key in the statement: of
    // two devices redeeming one code, exactly one parks its key.
    const redeemed = await deviceLinksRepository.redeem(record, {
        deviceCodeHash: hashDeviceCode(deviceCode),
        publicKey: params.publicKey,
        keyId: params.keyId,
        fingerprint: params.fingerprint,
        algorithm,
        deviceName: params.deviceName,
        platform: params.platform,
        matchNumber,
        choices: record.reach ? null : generateChoices(matchNumber),
    });

    if (!redeemed)
    {
        refuseMissedTransition(
            await deviceLinksRepository.findByUserCode(userCode),
            'issued',
            () => new DeviceLinkNotFoundError(),
        );
    }

    return {
        deviceCode,
        matchNumber,
        expiresAtMillis: redeemed.expiresAt.getTime(),
        intervalMillis: getDeviceAuthConfig().intervalMs,
        ...narrowingEcho(redeemed),
    };
}

/** The issuer asking where its link stands. */
export async function getDeviceLinkStatusService(params: DeviceLinkParams): Promise<DeviceLinkStatusResult>
{
    return describeLink(assertIssuedBy(await deviceLinksRepository.findByLinkId(params.linkId), params.issuer));
}

/**
 * The issuer picked a number — tapped one of three, or typed it on a narrowed
 * link; `choice` is that number either way.
 *
 * The right one approves the link; any other denies it on the spot, and the
 * refusal is committed before the error answers — there is no second pick. The
 * route is not wrapped in `Transactional()` for exactly that reason: a rollback
 * would undo the denial and hand the issuer another guess.
 *
 * The match number is fixed once a link is redeemed, so comparing against the
 * value read is safe; the transitions still name `redeemed`, so a deny or a
 * cancel landing in between wins or loses cleanly.
 *
 * The issuer's step-up is asked again here (`assertStepUp`), before the pick
 * is compared: the window may have closed since issue. Its refusal rolls the
 * transaction back with nothing written, so the link stays `redeemed` with its
 * number and the same pick confirms after a step-up — a refusal spends no pick.
 *
 * @throws StepUpRequiredError when the issuer is enrolled and this device has not stepped up recently
 */
export async function confirmDeviceLinkService(params: ConfirmDeviceLinkParams): Promise<DeviceLinkStatusResult>
{
    // Its own transaction, under the issuer's account lock, committed before
    // a wrong pick is answered: the denial has to outlive the refusal.
    const decided = await runInTransaction(async () =>
    {
        const record = await lockIssuedLink(params);

        assertAwaitingDecision(record);
        await assertStepUp({ userId: params.issuer.userId, credential: params.credential });

        return params.choice === record.matchNumber
            ? { approved: await approve(record, params.linkId, approverProfileOf(record, params.credential)) }
            : { denied: await refuse(record, 'wrong_match') };
    }, { context: 'auth:device-link-confirm' });

    if ('denied' in decided)
    {
        throw new DeviceLinkWrongMatchError();
    }

    return describeLink(decided.approved);
}

/**
 * The issuer's account locked (`usersRepository.lockAccount`) — every
 * transition of its links is a write of its credential state — and the link
 * read under that lock, refused unless this issuer issued it.
 */
async function lockIssuedLink(params: DeviceLinkParams): Promise<DeviceLinkRecord>
{
    await usersRepository.lockAccount(params.issuer.userId);

    return assertIssuedBy(await deviceLinksRepository.findByLinkId(params.linkId), params.issuer);
}

/**
 * The application profile confirming a narrowed link, recorded so the poll
 * copies that profile's step-up record rather than the record of the device
 * key whose id it reports; null for any other credential, and on an ordinary
 * link, whose key carries no record.
 */
function approverProfileOf(record: DeviceLinkRecord, credential: PrincipalCredential): string | null
{
    return record.reach !== null && credential.kind === 'appProfile' ? credential.profile : null;
}

/**
 * Move a redeemed link to approved. The issuing key is judged again in the
 * statement, under a share lock on its row: an issuer signed out between the
 * read and now approves nothing.
 */
async function approve(record: DeviceLinkRecord, linkId: string, approverProfile: string | null): Promise<DeviceLink>
{
    const approved = await deviceLinksRepository.approve(record, approverProfile);

    if (!approved)
    {
        refuseMissedTransition(
            await deviceLinksRepository.findByLinkId(linkId),
            'redeemed',
            () => new DeviceLinkAlreadyHandledError(),
        );
    }

    return approved;
}

/** The issuer refused the device, so it is told no instead of timing out. */
export async function denyDeviceLinkService(params: DeviceLinkParams): Promise<DeviceLinkStatusResult>
{
    return await runInTransaction(async () =>
    {
        const record = await lockIssuedLink(params);

        assertAwaitingDecision(record);

        return describeLink(await refuse(record, 'refused'));
    }, { context: 'auth:device-link-deny' });
}

async function refuse(record: DeviceLinkRecord, reason: DeviceLinkDeniedReason): Promise<DeviceLink>
{
    const denied = await deviceLinksRepository.deny(record, reason);

    if (!denied)
    {
        refuseMissedTransition(
            await deviceLinksRepository.findByLinkId(record.linkId),
            'redeemed',
            () => new DeviceLinkAlreadyHandledError(),
        );
    }

    return denied;
}

/**
 * The issuer closed its screen, or took back a number it accepted, before the
 * new device collected its key. The link is expired, so a device holding its
 * code, showing a match number, or approved and not yet polling is told so.
 * A consumed link is not reached: its key is signed out, not cancelled.
 */
export async function cancelDeviceLinkService(params: DeviceLinkParams): Promise<DeviceLinkStatusResult>
{
    return await runInTransaction(
        () => cancelIssuedLink(params),
        { context: 'auth:device-link-cancel' },
    );
}

/**
 * The cancel, run in `cancelDeviceLinkService`'s transaction. The status is
 * read under the account lock the poll takes before it spends an approved
 * link, so a cancel and a collection run one after the other: the later one
 * finds the link expired or consumed, and the conditional update moves only
 * what it names.
 */
async function cancelIssuedLink(params: DeviceLinkParams): Promise<DeviceLinkStatusResult>
{
    const record = await lockIssuedLink(params);

    if (!['issued', 'redeemed', 'approved'].includes(record.status))
    {
        throw new DeviceLinkAlreadyHandledError();
    }

    const cancelled = await deviceLinksRepository.cancel(record);

    if (!cancelled)
    {
        refuseMissedTransition(
            await deviceLinksRepository.findByLinkId(params.linkId),
            record.status,
            () => new DeviceLinkAlreadyHandledError(),
        );
    }

    return describeLink(cancelled);
}

/**
 * The new device asking whether the issuer has answered.
 *
 * Approved is the one branch with a side effect, and it is device-code login's
 * one-shot: the link is spent by a conditional update naming `approved` — and the
 * issuing key, so a link whose issuer signed out after confirming registers
 * nothing — and of two polls arriving together exactly one registers the key.
 *
 * A narrowed link's key is registered held to its reach for its lifetime, and
 * given a copy of the confirming credential's step-up record in the same
 * transaction.
 */
export async function pollDeviceLinkService(params: PollDeviceLinkParams): Promise<PollDeviceAuthResult>
{
    return await runInTransaction(
        () => judgeLinkPoll(params),
        { context: 'auth:device-link-poll' },
    );
}

/**
 * The poll, run in `pollDeviceLinkService`'s transaction: the spend and the key
 * it registers commit together, or neither does.
 */
async function judgeLinkPoll(params: PollDeviceLinkParams): Promise<PollDeviceAuthResult>
{
    const deviceCodeHash = hashDeviceCode(params.deviceCode);
    const record = assertReachable(await deviceLinksRepository.findByDeviceCodeHash(deviceCodeHash));

    if (record.status === 'denied')
    {
        throw refusalFor(record);
    }

    if (record.status === 'redeemed')
    {
        return {
            status: 'pending',
            intervalMillis: Math.max(0, getDeviceAuthConfig().intervalMs - (params.waitedMillis ?? 0)),
        };
    }

    // The account the key joins is locked (`usersRepository.lockAccount`) before
    // the link is spent and the issuing key's row is read under share.
    await usersRepository.lockAccount(record.issuerUserId);
    const consumed = await deviceLinksRepository.consumeApproved(record.issuerUserId, deviceCodeHash);

    if (!consumed)
    {
        refuseMissedTransition(
            await deviceLinksRepository.findByDeviceCodeHash(deviceCodeHash),
            'approved',
            () => new DeviceLinkNotFoundError(),
        );
    }

    const key = parkedKey(consumed);
    const narrowing = keyNarrowingOf(consumed);
    const login = await completeDeviceLogin({
        userId: consumed.issuerUserId,
        approvingKeyId: consumed.issuerKeyId,
        key,
        channel: 'device-link',
        provenance: params,
        narrowing,
        missingAccount: () => new DeviceLinkNotFoundError(),
        expiredRecord: () => new DeviceLinkExpiredError(),
    });

    if (narrowing)
    {
        await carryApproverStepUp(consumed, key.keyId);
    }

    return { status: 'approved', ...login };
}

/** The narrowing a consumed link registers its key under; undefined for an ordinary link. */
function keyNarrowingOf(link: DeviceLink): KeyNarrowing | undefined
{
    return link.reach && link.keyLifetimeMs !== null
        ? { reach: link.reach, lifetimeMs: link.keyLifetimeMs }
        : undefined;
}

/**
 * Give a narrowed key the step-up record of the credential that confirmed its
 * link, the whole proof as it stands at collection — so the key's window is
 * that credential's, judged the same way and closing at the same moment. After
 * the key is written (the record names it) and in the poll's transaction,
 * under the account lock it holds. An ordinary link's key carries none: a full
 * key never inherits a window.
 */
async function carryApproverStepUp(link: DeviceLink, keyId: string): Promise<void>
{
    await mfaVerificationsRepository.copyToKeyId(link.issuerUserId, approverOf(link), keyId);
}

/**
 * The credential that confirmed a link: the application profile it records,
 * reporting the issuing key's id, or else the issuing key itself.
 */
function approverOf(link: DeviceLink): StartingCredential
{
    return link.approverProfile === null
        ? { kind: 'deviceKey', keyId: link.issuerKeyId }
        : { kind: 'appProfile', profile: link.approverProfile, keyId: link.issuerKeyId };
}

/** What the new device is told about a denied link, by the reason the denial recorded. */
function refusalFor(record: DeviceLink): Error
{
    if (record.deniedReason === 'wrong_match')
    {
        return new DeviceLinkWrongMatchError({
            message: 'The number picked on the signed-in device was not the one shown here. Scan a new code to try again.',
        });
    }

    return new DeviceLinkDeniedError();
}

/**
 * The key a consumed link parked. Every column is set by the redeem that any
 * consumed link went through, but they are nullable, so the impossible case is
 * refused rather than coerced.
 */
function parkedKey(link: DeviceLink): ParkedDeviceKey
{
    const { keyId, publicKey, fingerprint, algorithm } = link;

    if (!keyId || !publicKey || !fingerprint || !algorithm)
    {
        throw new DeviceLinkNotFoundError();
    }

    return { keyId, publicKey, fingerprint, algorithm, deviceName: link.deviceName, platform: link.platform };
}

/**
 * Hold the issuer's `status` while its link waits on the other device: until a
 * device redeems the code, or until the redeeming device collects its approval.
 *
 * Called by the status route's long-poll middleware. A link another key issued
 * is not waited on — the judgement that follows refuses it.
 *
 * @returns milliseconds the request waited; 0 when it did not wait at all
 */
export async function waitForDeviceLinkStatusService(params: WaitForDeviceLinkStatusParams): Promise<number>
{
    return holdWhileUnmoved(
        () => deviceLinksRepository.findByLinkId(params.linkId),
        record => isIssuedBy(record, params.issuer) && (record.status === 'issued' || record.status === 'approved'),
        params.waitMillis,
        params.signal,
    );
}

/**
 * Hold the new device's `poll` while its link waits on the issuer's pick.
 *
 * Called by the poll route's long-poll middleware; see
 * `waitForDeviceAuthAnswerService`, which this mirrors.
 *
 * @returns milliseconds the request waited; 0 when it did not wait at all
 */
export async function waitForDeviceLinkAnswerService(params: WaitForDeviceLinkAnswerParams): Promise<number>
{
    const deviceCodeHash = hashDeviceCode(params.deviceCode);

    return holdWhileUnmoved(
        () => deviceLinksRepository.findByDeviceCodeHash(deviceCodeHash),
        record => record.status === 'redeemed',
        params.waitMillis,
        params.signal,
    );
}

function isIssuedBy(record: DeviceLinkRecord, issuer: DeviceLinkIssuer): boolean
{
    return record.issuerUserId === issuer.userId && record.issuerKeyId === issuer.keyId;
}

/**
 * Hold a request while its link stays alive and in the state it was found in.
 *
 * The reads here only decide whether to keep waiting, never the answer — the
 * route judges the link again once the wait ends. Every way out hands the request
 * on to be judged and none throws: the TTL, the wait running out, the caller
 * hanging up, shutdown (so the answer is the current one rather than a cut
 * connection), and a failed read, whose error the judgement repeats inside the
 * route where it becomes an answer a client can read.
 */
async function holdWhileUnmoved(
    read: () => Promise<DeviceLinkRecord | null>,
    waitable: (record: DeviceLinkRecord) => boolean,
    waitMillis: number,
    signal?: AbortSignal,
): Promise<number>
{
    const requested = Math.min(waitMillis, getDeviceAuthConfig().maxWaitMs);
    const record = requested > 0 ? await read().catch(() => null) : null;

    if (!record || isDead(record) || !waitable(record) || waitingOnDeviceLink(record.id) >= MAX_WAITERS_PER_RECORD)
    {
        return 0;
    }

    const startedAt = Date.now();
    const deadline = Math.min(startedAt + requested, record.expiresAt.getTime());
    const unmoved = async () =>
    {
        const current = await read().catch(() => null);

        return current !== null && !isDead(current) && current.status === record.status;
    };

    await holdDeviceLinkWait(record.id, () => waitUntil(record.id, deadline, unmoved, signal));

    return Date.now() - startedAt;
}

/** Park, re-read, repeat — until the link moves, the deadline passes, or the wait has to end. */
async function waitUntil(id: number, deadline: number, unmoved: () => Promise<boolean>, signal?: AbortSignal): Promise<void>
{
    while (!signal?.aborted && !getShutdownManager().isShuttingDown())
    {
        const remaining = deadline - Date.now();

        if (remaining <= 0)
        {
            return;
        }

        await waitForDeviceLinkMove(id, Math.min(remaining, WAIT_RECHECK_MS), signal);

        if (!await unmoved())
        {
            return;
        }
    }
}
