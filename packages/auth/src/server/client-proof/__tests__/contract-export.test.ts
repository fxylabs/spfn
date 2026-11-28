/**
 * The exported contract bundle must describe the server that is actually here.
 *
 * Two failure modes get closed:
 *
 * 1. **The committed export drifts from the assembler.** Someone edits
 *    `contracts/mobile/*.json` by hand, or changes a source module without
 *    re-exporting. The first block regenerates and compares bytes.
 * 2. **The assembler's declarations drift from the runtime.** Type shapes,
 *    error statuses and wire headers are declared in `contract-bundle.ts`, not
 *    derived from the decoders and encoders. The rest of this file exercises
 *    the real decoders/encoders against every declaration, so a declaration
 *    that stops describing the server fails here.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
    CORE_TIME_OPERATION_ID,
    CORE_TIME_ROUTE,
    ServerTimeResponseSchema,
} from '@spfn/core/server';

import {
    ChannelDisabledError,
    SecondFactorEnrolmentRequiredError,
    SecondFactorMethodDisabledError,
    SecondFactorRequiredError,
    DeviceAuthAlreadyHandledError,
    DeviceAuthDeniedError,
    DeviceAuthExpiredError,
    DeviceAuthNotFoundError,
    DeviceLinkDeniedError,
    DeviceLinkExpiredError,
    DeviceLinkNotFoundError,
    DeviceLinkWrongMatchError,
    KeyAlgorithmMismatchError,
    KeyRevokedError,
    AccountNotFoundError,
    OAuthEmailInUseError,
    OAuthProviderLinkOnlyError,
    PasskeyProofRequiredError,
    PasswordChangeRequiredError,
    SignInRefusedError,
    SignupDisabledError,
} from '../../../errors/auth-errors';
import { CLIENT_PROOF_CONTENT_TYPE, CLIENT_PROOF_HEADERS } from '../admission';
import type { CanonicalValue } from '../canonical-json';
import {
    BUNDLE_FILENAME,
    buildMobileContractBundle,
    CONTRACT_ENUMS,
    CONTRACT_VERSION,
    PROVENANCE_FILENAME,
    renderMobileContractExport,
} from '../contract-bundle';
import { KEY_TTL_DAYS } from '../../lib/key-policy';
import { ROUTE_CHANNELS, ROUTE_ENROLMENT } from '../../routes/channels';
import {
    AUTH_SURFACE_OPERATIONS,
    CONTRACT_OPERATIONS,
    CORE_PREREQUISITE_OPERATIONS,
    ContractTypeError,
    decodeEchoRequest,
    decodeHandshakeRequest,
    decodeListItemsRequest,
    encodeEchoResponse,
    encodeHandshakeResponse,
    encodeListItemsResponse,
} from '../contract-types';
import { ClientProofRefusal, type ClientProofErrorCode } from '../refusal';
import { DeviceAuthPollResponseSchema, OAuthNativeProfileSchema } from '../../routes/schema';
import { DEFAULT_KEY_ALGORITHM } from '../../services/key.service';
import type { PollDeviceAuthResult } from '../../services/device-auth.service';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..', '..');
const exportDir = join(repoRoot, 'contracts', 'mobile');

const bundle = buildMobileContractBundle();

interface FieldShape { name: string; type: string; optional: boolean }

interface TypeShape { name: string; fields: FieldShape[] }

const declaredTypes = bundle.types as TypeShape[];

function typeNamed(name: string): TypeShape
{
    const found = declaredTypes.find((type) => type.name === name);
    if (found === undefined)
    {
        throw new Error(`the bundle declares no type named ${name}`);
    }

    return found;
}

/** A canonical object carrying one value per declared field. */
function sampleOf(typeName: string, only?: (field: FieldShape) => boolean): Map<string, CanonicalValue>
{
    const members = new Map<string, CanonicalValue>();
    for (const field of typeNamed(typeName).fields)
    {
        if (only !== undefined && !only(field))
        {
            continue;
        }
        members.set(field.name, sampleValueOf(field.type));
    }

    return members;
}

function sampleValueOf(type: string): CanonicalValue
{
    if (type === 'integer')
    {
        return 1n;
    }
    if (type === 'boolean')
    {
        return true;
    }

    return 'x';
}

const DECODERS: Record<string, (value: CanonicalValue) => unknown> = {
    HandshakeRequest: decodeHandshakeRequest,
    EchoRequest: decodeEchoRequest,
    ListItemsRequest: decodeListItemsRequest,
};

describe('the committed export matches the assembler', () =>
{
    const rendered = renderMobileContractExport();

    it('bundle bytes are what the assembler produces', () =>
    {
        expect(readFileSync(join(exportDir, BUNDLE_FILENAME), 'utf8')).toBe(rendered.bundle);
    });

    it('provenance bytes are what the assembler produces', () =>
    {
        expect(readFileSync(join(exportDir, PROVENANCE_FILENAME), 'utf8')).toBe(rendered.provenance);
    });

    it('the provenance digest is the real digest of the committed bundle', () =>
    {
        const provenance = JSON.parse(readFileSync(join(exportDir, PROVENANCE_FILENAME), 'utf8'));
        expect(provenance.contract.bundleSha256).toBe(rendered.bundleSha256);
    });

    it('the decimal grammar reaches the committed file, not only the TypeScript comments', () =>
    {
        // A rule a consumer cannot read is not a declared rule. These four are
        // what the 0.7.0 grammar change promises, so they are asserted against the
        // bytes on disk rather than the assembled object.
        const committed = JSON.parse(readFileSync(join(exportDir, BUNDLE_FILENAME), 'utf8'));
        const grammar = committed.typeGrammar;

        expect(grammar.scalars).toEqual(['string', 'integer', 'boolean']);
        expect(grammar.decimal).toContain('decimal<scale>');
        expect(grammar.decimalScaleRule).toContain('breaking change');
        expect(grammar.decimalGeneratorRule).toContain('never rounded');
        expect(grammar).not.toHaveProperty('integerVersusNumber');
    });

    it('serialization is stable across runs', () =>
    {
        expect(renderMobileContractExport().bundle).toBe(rendered.bundle);
    });

    it('spfn-mobile validate.sh finds the allowlist line it greps for', () =>
    {
        expect(rendered.bundle).toContain('"allowed": ["clientProofV1"]');
    });
});

describe('operations describe the routes the server answers', () =>
{
    const ALL_OPERATIONS = [
        ...CORE_PREREQUISITE_OPERATIONS,
        ...CONTRACT_OPERATIONS,
        ...AUTH_SURFACE_OPERATIONS,
    ];

    it('the bundle carries exactly the implemented operations', () =>
    {
        // Less the route key each /_auth operation is matched to the router by,
        // which is not exported; closedChannel, secondFactor and passwordChange
        // are checked on their own below.
        const exported = (bundle.operations as Record<string, unknown>[])
            .map(({ closedChannel: _closedChannel, secondFactor: _secondFactor, passwordChange: _passwordChange, ...operation }) => operation);

        expect(exported).toEqual(ALL_OPERATIONS.map(({ route: _route, ...operation }) => operation));
    });

    it('#309: an operation carries secondFactor exactly when it is signed in and not an enrolment route', () =>
    {
        const marked = (bundle.operations as { id: string; authProfile: string; secondFactor?: unknown }[])
            .filter((operation) => operation.secondFactor !== undefined);

        expect(marked.map((operation) => operation.id)).toEqual(ALL_OPERATIONS
            .filter((operation) => operation.authProfile === 'clientProofV1')
            .filter((operation) => operation.route === undefined || ROUTE_ENROLMENT[operation.route].secondFactorEnrolment === 'none')
            .map((operation) => operation.id));
        expect(marked.every((operation) => (operation.secondFactor as Record<string, unknown>).enrolmentRequired !== undefined))
            .toBe(true);
        expect(marked.map((operation) => operation.secondFactor))
            .toEqual(marked.map(() => ({ enrolmentRequired: { error: 'SecondFactorEnrolmentRequiredError' } })));
    });

    it('#362: an operation carries passwordChange exactly when it is signed in and its route does not lead to the change', () =>
    {
        // Held to the passwordChange column of the table the server gates
        // with: an operation marked that the server admits (auth.mfa.status)
        // tells a native client it cannot reach the step it needs, and one left
        // unmarked hides a refusal it will meet.
        const marked = (bundle.operations as { id: string; passwordChange?: unknown }[])
            .filter((operation) => operation.passwordChange !== undefined);

        expect(marked.map((operation) => operation.id)).toEqual(ALL_OPERATIONS
            .filter((operation) => operation.authProfile === 'clientProofV1')
            .filter((operation) => operation.route === undefined || ROUTE_ENROLMENT[operation.route].passwordChange === 'refuse')
            .map((operation) => operation.id));
        expect(marked.map((operation) => operation.passwordChange))
            .toEqual(marked.map(() => ({ error: 'PasswordChangeRequiredError' })));
        expect(marked.map((operation) => operation.id)).not.toContain('auth.mfa.status');
        expect(marked.map((operation) => operation.id)).toContain('auth.keys.list');
    });

    it('#308: an operation carries closedChannel exactly when ROUTE_CHANNELS gates its route', () =>
    {
        const marked = (bundle.operations as { id: string; closedChannel?: unknown }[])
            .filter((operation) => operation.closedChannel !== undefined)
            .map((operation) => [operation.id, operation.closedChannel]);
        const closedBy = (id: string) =>
        {
            const channel = ROUTE_CHANNELS[AUTH_SURFACE_OPERATIONS.find((operation) => operation.id === id)!.route!];

            return { channels: [channel], error: 'ChannelDisabledError' };
        };

        expect(marked).toEqual([
            'auth.enroll.register',
            'auth.device.start', 'auth.device.poll', 'auth.device.info', 'auth.device.approve', 'auth.device.deny',
            'auth.deviceLink.redeem', 'auth.deviceLink.poll',
        ].map((id) => [id, closedBy(id)]));
        expect(marked.map(([, closed]) => (closed as { channels: string[] }).channels[0]))
            .toEqual(['signup', 'deviceCode', 'deviceCode', 'deviceCode', 'deviceCode', 'deviceCode', 'deviceLink', 'deviceLink']);
        expect(AUTH_SURFACE_OPERATIONS.every((operation) => operation.route !== undefined)).toBe(true);
    });

    it('every operation names types the bundle declares', () =>
    {
        for (const operation of ALL_OPERATIONS)
        {
            if (operation.requestType !== undefined)
            {
                expect(declaredTypes.map((type) => type.name)).toContain(operation.requestType);
            }
            if (operation.responseType !== undefined)
            {
                expect(declaredTypes.map((type) => type.name)).toContain(operation.responseType);
            }
        }
    });

    it('only the operation with no response body omits a response type', () =>
    {
        // No response type means no body, and deny is the one operation that
        // answers 204. Missing anywhere else it is an omission, and a consumer
        // would be left with an answer it was never told how to read.
        const bodyless = ALL_OPERATIONS.filter((operation) => operation.responseType === undefined);

        expect(bodyless.map((operation) => operation.id)).toEqual(['auth.device.deny']);
        expect((bundle.restOperations as Record<string, string>).responseBody).toContain('204');
    });

    // I1 — the /_auth surface is exported as contract operations.
    it('I1: register, login, oauthNative and the key operations are exported', () =>
    {
        const byId = new Map(AUTH_SURFACE_OPERATIONS.map((operation) => [operation.id, operation]));
        expect(byId.get('auth.enroll.register')?.path).toBe('/_auth/register');
        expect(byId.get('auth.enroll.login')?.path).toBe('/_auth/login');
        expect(byId.get('auth.enroll.oauthNative')?.path).toBe('/_auth/oauth/{provider}/native');
        expect(byId.get('auth.enroll.oauthAppleRelayStart')?.path).toBe('/_auth/oauth/apple/native/start');
        expect(byId.get('auth.keys.rotate')?.path).toBe('/_auth/keys/rotate');
        expect(byId.get('auth.keys.list')?.path).toBe('/_auth/keys/list');
        expect(byId.get('auth.keys.revoke')?.path).toBe('/_auth/keys/revoke');
        expect(byId.get('auth.keys.revokeAll')?.path).toBe('/_auth/keys/revoke-all');
    });

    // 서명은 본문 바이트를 덮는다. 주소에 값이 끼면 클라이언트와 서버가 같은 문자열을
    // 만들어야 하는데 그 정규화 규칙이 없다 — 그래서 모든 operation이 POST이고 인자는 본문에 있다.
    it('operations that carry arguments remain POST with them in the body; the bodyless ones are GET', () =>
    {
        // A GET is admissible only when there are no arguments at all: a proof
        // covers the body bytes, and an operation with arguments in the address
        // would need a normalization rule for that string which nothing states.
        // `core.time` and `auth.mfa.status` are the two that take none.
        const BODYLESS = ['core.time', 'auth.mfa.status'];

        for (const operation of [...CONTRACT_OPERATIONS, ...AUTH_SURFACE_OPERATIONS])
        {
            if (BODYLESS.includes(operation.id))
            {
                expect(operation.method, operation.id).toBe('GET');
                expect(operation, operation.id).not.toHaveProperty('requestType');

                continue;
            }

            expect(operation.method).toBe('POST');
            expect(operation.requestType).toBeDefined();
        }

        expect(CORE_PREREQUISITE_OPERATIONS).toHaveLength(1);
        expect(CORE_PREREQUISITE_OPERATIONS[0].method).toBe('GET');
        expect(CORE_PREREQUISITE_OPERATIONS[0]).not.toHaveProperty('requestType');

        const proven = AUTH_SURFACE_OPERATIONS.filter(op => op.authProfile === 'clientProofV1');
        for (const operation of proven)
        {
            expect(operation.path).not.toMatch(/\{/);
        }
    });

    // 필드가 없는 타입은 소비자 codegen이 만들지 못한다 (Kotlin data class는 인자가 1개 이상).
    it('no declared type is empty — a consumer cannot generate one', () =>
    {
        for (const type of declaredTypes)
        {
            expect(type.fields.length).toBeGreaterThan(0);
        }
    });

    // I2 — the unproven class is stated and covers clock sync, enrollment and
    // the device-code and device-link operations a keyless device calls.
    it('I2: core time, the three enrollment operations, device start/poll, device-link redeem/poll and mfa verify are the unproven class', () =>
    {
        const unproven = ALL_OPERATIONS
            .filter((operation) => operation.authProfile === 'none')
            .map((operation) => operation.id)
            .sort();
        // `auth.mfa.verify` is unproven on the enrollment terms exactly: the key
        // it activates is inactive until it succeeds, so there is nothing yet to
        // sign the call with (#95).
        expect(unproven).toEqual([
            'auth.device.poll',
            'auth.device.start',
            'auth.deviceLink.poll',
            'auth.deviceLink.redeem',
            'auth.enroll.login',
            'auth.enroll.oauthAppleRelayStart',
            'auth.enroll.oauthNative',
            'auth.enroll.register',
            'auth.mfa.verify',
            'core.time',
        ]);

        const classes = bundle.operationAuthClasses as Record<string, string>;
        expect(classes.none).toContain('neither proof headers nor a session header');
        expect(classes.rule).toContain('refuses an unproven call');
    });

    // I2 — key rotation is not unproven: it requires an admitted proof.
    it('I2: keys/rotate is a proven operation', () =>
    {
        const rotate = AUTH_SURFACE_OPERATIONS.find((operation) => operation.id === 'auth.keys.rotate');
        expect(rotate?.authProfile).toBe('clientProofV1');
        expect(rotate?.requiresSession).toBe(false);
    });

    // I4 — the advertised TTL is the one the key service stamps.
    it('I4: keyPolicy states the 90-day TTL the key service actually applies', () =>
    {
        const keyPolicy = bundle.keyPolicy as { ttlDays: number; rotationOperation: string };
        expect(keyPolicy.ttlDays).toBe(KEY_TTL_DAYS);
        expect(keyPolicy.ttlDays).toBe(90);
        expect(keyPolicy.rotationOperation).toBe('auth.keys.rotate');
    });

    // I6 — device-code login is exported whole: the approver's three operations
    // and the two the device being let in calls.
    it('I6: all five device-code operations are exported at the paths the routes answer', () =>
    {
        const byId = new Map(AUTH_SURFACE_OPERATIONS.map((operation) => [operation.id, operation]));

        expect(byId.get('auth.device.start')?.path).toBe('/_auth/device/start');
        expect(byId.get('auth.device.poll')?.path).toBe('/_auth/device/poll');
        expect(byId.get('auth.device.info')?.path).toBe('/_auth/device/info');
        expect(byId.get('auth.device.approve')?.path).toBe('/_auth/device/approve');
        expect(byId.get('auth.device.deny')?.path).toBe('/_auth/device/deny');
    });

    it('I6: start and poll are unproven, because no key exists yet to sign them with', () =>
    {
        // Mislabelling these clientProofV1 would describe a flow nobody can run:
        // the device is calling them precisely because it has no registered key.
        for (const id of ['auth.device.start', 'auth.device.poll'])
        {
            const operation = AUTH_SURFACE_OPERATIONS.find((entry) => entry.id === id);

            expect(operation?.authProfile, id).toBe('none');
            expect(operation?.requiresSession, id).toBe(false);
        }

        const device = bundle.deviceAuthorization as Record<string, string>;
        expect(device.unprovenOperations).toContain('no registered key yet');
    });

    it('I6: the approver\'s three are proven on the same terms as the key operations', () =>
    {
        const keysList = AUTH_SURFACE_OPERATIONS.find((entry) => entry.id === 'auth.keys.list');

        for (const id of ['auth.device.info', 'auth.device.approve', 'auth.device.deny'])
        {
            const operation = AUTH_SURFACE_OPERATIONS.find((entry) => entry.id === id);

            expect(operation?.authProfile, id).toBe('clientProofV1');
            expect(operation?.requiresSession, id).toBe(keysList?.requiresSession);
        }

        const device = bundle.deviceAuthorization as Record<string, string>;
        expect(device.approverOperations).toContain('never from the request body');
    });

    it('I6: only approve is described as binding an account, because only approve does', () =>
    {
        // approveDeviceAuthService takes the caller's userId and writes it to the
        // record; getDeviceAuthInfoService and denyDeviceAuthService take a user
        // code and nothing else. Prose that gave all three an account binding
        // would have a client believe deny records who refused.
        const device = bundle.deviceAuthorization as Record<string, string>;

        expect(device.approverOperations).toContain('approve is the one of the three that binds an account');
        expect(device.approverOperations).toContain('info and deny bind nobody');
    });

    it('I6: the omitted algorithm has its default stated, since start is where it is fixed', () =>
    {
        // StartDeviceAuthRequest.algorithm and RedeemDeviceLinkRequest.algorithm
        // are the only optional algorithms in the contract — the two places a key
        // is parked before anyone agreed to it — and the value is read from the
        // key service rather than transcribed: a client that omits the field
        // would otherwise be guessing what its own key was registered as.
        const device = bundle.deviceAuthorization as Record<string, string>;
        const optionalAlgorithms = declaredTypes
            .flatMap((type) => type.fields.map((field) => ({ type: type.name, field })))
            .filter((entry) => entry.field.name === 'algorithm' && entry.field.optional);

        expect(optionalAlgorithms.map((entry) => entry.type)).toEqual(['StartDeviceAuthRequest', 'RedeemDeviceLinkRequest']);
        expect(device.algorithmDefaultRule).toContain(DEFAULT_KEY_ALGORITHM);
        expect(device.algorithmDefaultRule).toContain('StartDeviceAuthRequest');
    });

    it('I6: approve answers with the same description info does', () =>
    {
        const byId = new Map(AUTH_SURFACE_OPERATIONS.map((operation) => [operation.id, operation]));

        expect(byId.get('auth.device.approve')?.responseType).toBe(byId.get('auth.device.info')?.responseType);
        expect(byId.get('auth.device.info')?.responseType).toBe('DeviceAuthInfoResponse');
    });

    it('I6: deny declares no response type, and the bundle says what that means', () =>
    {
        const deny = AUTH_SURFACE_OPERATIONS.find((entry) => entry.id === 'auth.device.deny');
        const device = bundle.deviceAuthorization as Record<string, string>;

        expect(deny?.requestType).toBe('DenyDeviceAuthRequest');
        expect(deny).not.toHaveProperty('responseType');
        expect(device.denyResponseRule).toContain('204');
        expect(device.denyResponseRule).toContain('no responseType');
    });

    // I7 — device link's new-device half is exported; the issuer's half is not.
    it('I7: redeem and poll are exported at the paths the routes answer, and nothing else of device link', () =>
    {
        const byId = new Map(AUTH_SURFACE_OPERATIONS.map((operation) => [operation.id, operation]));
        const linkOperations = AUTH_SURFACE_OPERATIONS
            .filter((operation) => operation.id.startsWith('auth.deviceLink.'))
            .map((operation) => operation.id);

        expect(linkOperations).toEqual(['auth.deviceLink.redeem', 'auth.deviceLink.poll']);
        expect(byId.get('auth.deviceLink.redeem')?.path).toBe('/_auth/device/link/redeem');
        expect(byId.get('auth.deviceLink.poll')?.path).toBe('/_auth/device/link/poll');

        const link = bundle.deviceLink as Record<string, string>;
        expect(link.issuerOperations).toContain('not on this surface');
        expect(link.issuerOperations).toContain('bound to the key that signed issue');
    });

    it('I7: redeem and poll are unproven, because no key exists yet to sign them with', () =>
    {
        for (const id of ['auth.deviceLink.redeem', 'auth.deviceLink.poll'])
        {
            const operation = AUTH_SURFACE_OPERATIONS.find((entry) => entry.id === id);

            expect(operation?.authProfile, id).toBe('none');
            expect(operation?.requiresSession, id).toBe(false);
        }

        expect((bundle.deviceLink as Record<string, string>).unprovenOperations).toContain('no registered key yet');
    });

    it('I7: the link poll answers the device-code poll\'s own type — an approved link is the same login', () =>
    {
        const byId = new Map(AUTH_SURFACE_OPERATIONS.map((operation) => [operation.id, operation]));

        expect(byId.get('auth.deviceLink.poll')?.responseType).toBe(byId.get('auth.device.poll')?.responseType);
        expect(typeNamed('PollDeviceLinkRequest').fields).toEqual(typeNamed('PollDeviceAuthRequest').fields);
    });

    it('I7: redeem carries the start body with the code in front, and answers a whole match number', () =>
    {
        expect(typeNamed('RedeemDeviceLinkRequest').fields).toEqual([
            { name: 'userCode', type: 'string', optional: false },
            ...typeNamed('StartDeviceAuthRequest').fields,
        ]);
        expect(typeNamed('RedeemDeviceLinkResponse').fields.find((field) => field.name === 'matchNumber'))
            .toEqual({ name: 'matchNumber', type: 'integer', optional: false });

        const link = bundle.deviceLink as Record<string, string>;
        expect(link.matchRule).toContain('10 to 99');
        expect(link.matchRule).toContain('one time in three');
        expect(link.algorithmDefaultRule).toContain(DEFAULT_KEY_ALGORITHM);
    });

    // I5 — the three dev operations survive the 0.3.0 export.
    it('I5: the dev operations are still exported, unchanged in id and path', () =>
    {
        const ids = CONTRACT_OPERATIONS.map((operation) => operation.id);
        expect(ids).toEqual(['auth.clientProof.handshake', 'echo.send', 'items.list']);
        for (const operation of CONTRACT_OPERATIONS)
        {
            expect(operation.authProfile).toBe('clientProofV1');
        }
    });
});

describe('clientProofV1 clock synchronization imports the core contract', () =>
{
    const operation = CORE_PREREQUISITE_OPERATIONS[0];
    const policy = bundle.clockSynchronization as {
        appliesTo: string;
        operation: string;
        source: { package: string; routeContractSince: string };
        phase: string;
        epochField: string;
        requestBody: string;
        responseBody: string;
        unavailableBehavior: string;
        fallbackClock: string;
        failureRule: string;
        admissionBoundaries: { serverNowMinusIssuedAtMillis: number; outcome: string }[];
    };

    it('derives the operation identity, transport and admission from @spfn/core', () =>
    {
        expect(operation).toMatchObject({
            id: CORE_TIME_OPERATION_ID,
            method: CORE_TIME_ROUTE.method,
            path: CORE_TIME_ROUTE.path,
            authProfile: CORE_TIME_ROUTE.contract?.auth,
            requiresSession: CORE_TIME_ROUTE.contract?.requiresSession,
            responseType: 'ServerTimeResponse',
        });
        expect(CORE_TIME_ROUTE.contract?.response).toBe(ServerTimeResponseSchema);
        expect(policy.operation).toBe(operation.id);
        expect(policy.source).toEqual({
            package: '@spfn/core',
            routeContractSince: CORE_TIME_ROUTE.contract?.since,
        });
    });

    it('derives the response declaration from the imported closed schema', () =>
    {
        expect(typeNamed('ServerTimeResponse')).toEqual({
            name: 'ServerTimeResponse',
            fields: [{ name: 'serverTimeMillis', type: 'integer', optional: false }],
        });
        expect(ServerTimeResponseSchema.additionalProperties).toBe(false);
    });

    it('requires process-first synchronization and fails closed without a wall-clock fallback', () =>
    {
        expect(policy.appliesTo).toBe('clientProofV1');
        expect(policy.phase).toBe('before minting the first proof in each client process');
        expect(policy.epochField).toBe('serverTimeMillis');
        expect(policy.requestBody).toBe('none');
        expect(policy.responseBody).toContain('plain JSON');
        expect(policy.unavailableBehavior).toBe('failClosed');
        expect(policy.fallbackClock).toBe('prohibited');
        expect(policy.failureRule).toContain('does not mint or send a proof');
        expect(policy.failureRule).toContain('never silently falls back');
    });

    it('exports the complete four-cell admission boundary table', () =>
    {
        expect(policy.admissionBoundaries).toEqual([
            { serverNowMinusIssuedAtMillis: 0, outcome: 'accept' },
            { serverNowMinusIssuedAtMillis: -1, outcome: 'PROOF_EXPIRED' },
            { serverNowMinusIssuedAtMillis: 300_000, outcome: 'accept' },
            { serverNowMinusIssuedAtMillis: 300_001, outcome: 'PROOF_EXPIRED' },
        ]);
    });
});

describe('every operation records when it became available', () =>
{
    interface AvailabilityShape
    {
        id: string;
        since: string;
        deprecatedIn?: string;
        removedIn?: string;
    }

    const operations = bundle.operations as AvailabilityShape[];

    /**
     * The first version of the surviving line. 1.0.0 and 1.0.1 were withdrawn and
     * renumbered into 0.1.0 (commit 50013456), so nothing predates it.
     */
    const EARLIEST_VERSION = '0.1.0';

    const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

    function ordinal(version: string): number
    {
        const match = SEMVER.exec(version);
        if (match === null)
        {
            throw new Error(`"${version}" is not a three-part version`);
        }

        return (Number(match[1]) * 1_000_000) + (Number(match[2]) * 1_000) + Number(match[3]);
    }

    /**
     * The version each operation first shipped in, read off this repository's own
     * history. Pinned here so a later edit cannot quietly move one: a `since` that
     * says a later version than the operation actually shipped in is a falsified
     * history nothing else in the suite would catch.
     *
     * | operation | first commit | version there |
     * | auth.clientProof.handshake, echo.send, items.list | 50013456 | 0.1.0 |
     * | auth.enroll.{register,login,oauthNative}, auth.keys.rotate | c041ef48 | 0.3.0 |
     * | auth.keys.{list,revoke,revokeAll} | ee286775 | 0.4.1 |
     * | core.time | issue #146 | 0.9.0 |
     * | auth.device.{start,poll,info,approve,deny} | 1a5d6fd6 (#171), exported here | 0.10.0 |
     * | auth.mfa.{verify,status} | #95 PR 2, exported here | 0.13.0 |
     * | auth.deviceLink.{redeem,poll} | device link, exported here | 0.13.2 |
     * | auth.enroll.oauthAppleRelayStart | Sign in with Apple on Android (#149), exported here | 0.13.4 |
     */
    const RECORDED_HISTORY: Record<string, string> = {
        'auth.clientProof.handshake': '0.1.0',
        'echo.send': '0.1.0',
        'items.list': '0.1.0',
        'auth.enroll.register': '0.3.0',
        'auth.enroll.login': '0.3.0',
        'auth.enroll.oauthNative': '0.3.0',
        'auth.enroll.oauthAppleRelayStart': '0.13.4',
        'auth.keys.rotate': '0.3.0',
        'auth.keys.list': '0.4.1',
        'auth.keys.revoke': '0.4.1',
        'auth.keys.revokeAll': '0.4.1',
        'core.time': '0.9.0',
        'auth.device.start': '0.10.0',
        'auth.device.poll': '0.10.0',
        'auth.device.info': '0.10.0',
        'auth.device.approve': '0.10.0',
        'auth.device.deny': '0.10.0',
        'auth.mfa.verify': '0.13.0',
        'auth.mfa.status': '0.13.0',
        'auth.deviceLink.redeem': '0.13.2',
        'auth.deviceLink.poll': '0.13.2',
    };

    it('every exported operation carries a since', () =>
    {
        for (const operation of operations)
        {
            expect(typeof operation.since, operation.id).toBe('string');
            expect(operation.since, operation.id).toMatch(SEMVER);
        }
    });

    it('no since is later than the version being published, or earlier than the line starts', () =>
    {
        for (const operation of operations)
        {
            expect(ordinal(operation.since), `${operation.id} is from the future`)
                .toBeLessThanOrEqual(ordinal(CONTRACT_VERSION));
            expect(ordinal(operation.since), `${operation.id} predates the line`)
                .toBeGreaterThanOrEqual(ordinal(EARLIEST_VERSION));
        }
    });

    it('the backfill is the history git records, operation by operation', () =>
    {
        expect(Object.fromEntries(operations.map((operation) => [operation.id, operation.since])))
            .toEqual(RECORDED_HISTORY);
    });

    it('nothing is deprecated or removed yet', () =>
    {
        for (const operation of operations)
        {
            expect(operation.deprecatedIn, operation.id).toBeUndefined();
            expect(operation.removedIn, operation.id).toBeUndefined();
        }
    });

    // 오늘은 비어 있는 필드지만, 검사는 지금 심어 둔다. 첫 deprecation이 들어오는
    // 커밋에서 순서를 확인할 사람이 없어도 이 케이스들이 대신 확인한다.
    it('a removal is never recorded without the deprecation that precedes it', () =>
    {
        for (const operation of operations)
        {
            if (operation.removedIn === undefined)
            {
                continue;
            }
            expect(operation.deprecatedIn, `${operation.id} is removed but never deprecated`).toBeDefined();
        }
    });

    it('since, deprecatedIn and removedIn run in that order', () =>
    {
        for (const operation of operations)
        {
            const since = ordinal(operation.since);

            if (operation.deprecatedIn !== undefined)
            {
                expect(operation.deprecatedIn, operation.id).toMatch(SEMVER);
                expect(ordinal(operation.deprecatedIn), `${operation.id} deprecated before it existed`)
                    .toBeGreaterThanOrEqual(since);
            }
            if (operation.removedIn !== undefined)
            {
                expect(operation.removedIn, operation.id).toMatch(SEMVER);
                expect(ordinal(operation.removedIn), `${operation.id} removed before it existed`)
                    .toBeGreaterThanOrEqual(since);
            }
            if (operation.deprecatedIn !== undefined && operation.removedIn !== undefined)
            {
                expect(ordinal(operation.removedIn), `${operation.id} removed before it was deprecated`)
                    .toBeGreaterThan(ordinal(operation.deprecatedIn));
            }
        }
    });

    it('the bundle says what the three fields mean and how a removal is announced', () =>
    {
        const availability = bundle.operationAvailability as Record<string, string>;

        expect(availability.since).toContain('first appeared in');
        expect(availability.deprecatedIn).toContain('still served');
        expect(availability.removedIn).toContain('leaves this list');
        expect(availability.procedure).toContain('mark then wait then remove');
    });

    it('the bundle states that under allOrNothing these fields decide nothing', () =>
    {
        const availability = bundle.operationAvailability as Record<string, string>;
        const policy = bundle.compatibilityPolicy as Record<string, string>;

        expect(availability.verdictRule).toContain('decide nothing');
        expect(availability.verdictRule).toContain('perOperation');
        expect(policy.availability).toContain('descriptive');
    });
});

describe('every declared field type is inside the grammar the consumer parses', () =>
{
    // spfn-mobile's FieldType.parse recognises `array<…>` and treats anything
    // else as a named type. `Item[]` therefore becomes a type named "Item[]"
    // and breaks at compile time, not at parse time — which is exactly how it
    // reached a published bundle once. These assertions are that slip's fence.
    const SCALARS = ['string', 'integer', 'boolean'];
    const MIN_DECIMAL_SCALE = 1;
    const MAX_DECIMAL_SCALE = 18;
    const declaredNames = declaredTypes.map((type) => type.name);
    const declaredEnums = (bundle.enums as { name: string; values: string[] }[]);

    function decimalScale(type: string): number | null
    {
        const match = /^decimal<(\d+)>$/.exec(type);

        return match === null ? null : Number(match[1]);
    }

    function resolvable(type: string): boolean
    {
        if (SCALARS.includes(type))
        {
            return true;
        }

        const scale = decimalScale(type);
        if (scale !== null)
        {
            return scale >= MIN_DECIMAL_SCALE && scale <= MAX_DECIMAL_SCALE;
        }
        if (type.startsWith('array<') && type.endsWith('>'))
        {
            return resolvable(type.slice('array<'.length, -1));
        }
        if (type.startsWith('map<string,') && type.endsWith('>'))
        {
            return resolvable(type.slice('map<string,'.length, -1));
        }

        return declaredNames.includes(type) || declaredEnums.some((declared) => declared.name === type);
    }

    it('the grammar the bundle states is the one these types are written in', () =>
    {
        expect((bundle.typeGrammar as { scalars: string[] }).scalars).toEqual(SCALARS);
    });

    it('the scalar list carries no floating-point type', () =>
    {
        // 0.7.0 removed `number`. The encoding never admitted one — canonical
        // JSON calls a fraction an error — so a grammar that kept offering it was
        // declaring a shape the server could not have written.
        const grammar = bundle.typeGrammar as Record<string, unknown>;

        expect(SCALARS).not.toContain('number');
        expect(grammar).not.toHaveProperty('integerVersusNumber');
        expect(JSON.stringify(grammar.scalars)).not.toContain('number');
    });

    it('the grammar states the decimal spelling and what its wire value means', () =>
    {
        const grammar = bundle.typeGrammar as Record<string, string>;

        expect(grammar.decimal).toContain('decimal<scale>');
        expect(grammar.decimal).toContain('integer divided by 10 to the scale');
        expect(grammar.decimal).toContain('only decimal spelling');
    });

    it('the grammar states the scale bounds that keep the wire value inside int64', () =>
    {
        // The wire value is a signed 64-bit integer, so the scale cannot run past
        // the largest power of ten one holds. Scale 0 is `integer` spelled the
        // long way and is not a scale at all.
        const grammar = bundle.typeGrammar as Record<string, string>;

        expect(grammar.decimal).toContain(`from ${MIN_DECIMAL_SCALE} to ${MAX_DECIMAL_SCALE}`);
        expect(grammar.decimal).toContain('Scale 0 is integer written the long way and is not a valid scale');
        expect(grammar.decimal).toContain('signed 64-bit integers only');
    });

    it('the grammar declares that a scale change is breaking and renames the field', () =>
    {
        // Promoted from the #95 decision: a scale is part of the type, so moving
        // it is a version bump, and the unit belongs in the name the way AtMillis
        // is in every moment's name.
        const grammar = bundle.typeGrammar as Record<string, string>;

        expect(grammar.decimalScaleRule).toContain('breaking change');
        expect(grammar.decimalScaleRule).toContain('version bump');
        expect(grammar.decimalScaleRule).toContain('renamed');
        expect(grammar.decimalScaleRule).toContain('AtMillis');
    });

    it('the grammar declares the decimal type a generator emits and its refusal to round', () =>
    {
        // The other promoted rule. A binary float would reintroduce exactly the
        // representation the removal of `number` took out, and rounding would move
        // the decision about a value's worth into the client.
        const grammar = bundle.typeGrammar as Record<string, string>;

        expect(grammar.decimalGeneratorRule).toContain('Swift Decimal');
        expect(grammar.decimalGeneratorRule).toContain('Kotlin BigDecimal');
        expect(grammar.decimalGeneratorRule).toContain('never a binary float');
        expect(grammar.decimalGeneratorRule).toContain('rejected at encoding time and never rounded');
    });

    it('an unknown spelling stays a contract error rather than something to guess at', () =>
    {
        // The fence an old consumer meets: `decimal<2>` reaching a generator that
        // predates the spelling is read as a type name and fails at compile time,
        // which is the outcome this rule asks for.
        const grammar = bundle.typeGrammar as Record<string, string>;

        expect(grammar.rule).toContain('contract error');
        expect(grammar.rule).toContain('fails at compile');
        expect(resolvable('decimal<0>')).toBe(false);
        expect(resolvable(`decimal<${MAX_DECIMAL_SCALE + 1}>`)).toBe(false);
        expect(resolvable('decimal<2>')).toBe(true);
        expect(resolvable('number')).toBe(false);
    });

    it('the grammar names both container spellings and no others', () =>
    {
        const grammar = bundle.typeGrammar as Record<string, string>;

        expect(grammar.array).toContain('array<T>');
        expect(grammar.map).toContain('map<string,T>');
        expect(grammar.map).toContain('only map spelling');
    });

    it('the grammar states the millisecond date convention instead of a date scalar', () =>
    {
        const grammar = bundle.typeGrammar as Record<string, string>;

        expect(SCALARS).not.toContain('date');
        expect(grammar.dateConvention).toContain('AtMillis');
        expect(grammar.dateConvention).toContain('milliseconds since the Unix epoch');
    });

    it('every field naming a moment in time is an integer ending in AtMillis', () =>
    {
        // Both halves of the convention. A `string` holding an ISO timestamp is the
        // second representation the grammar refuses, so the type is asserted too —
        // checking only the name would let one through. KeySummary's four date
        // fields were exactly that until 0.5.0.
        for (const type of declaredTypes)
        {
            for (const field of type.fields)
            {
                const path = `${type.name}.${field.name}`;

                if (!/(^|[a-z])(At|Time)([A-Z]|$)/.test(field.name))
                {
                    continue;
                }

                expect(field.type, path).toBe('integer');
                expect(field.name, path).toMatch(/Millis$/);
            }
        }
    });

    it('no string field holds a date', () =>
    {
        // The rule above passes vacuously if a date field is renamed out of the
        // pattern. This catches the other direction: a string that reads like a
        // moment, whatever it is called.
        for (const type of declaredTypes)
        {
            for (const field of type.fields)
            {
                if (field.type !== 'string')
                {
                    continue;
                }

                expect(field.name, `${type.name}.${field.name}`).not.toMatch(/(^|[a-z])(At|Time|Date)([A-Z]|$)/);
            }
        }
    });

    it('the bundle states that the date convention has no exceptions', () =>
    {
        const grammar = bundle.typeGrammar as Record<string, string>;

        expect(grammar.dateConventionExceptions).toContain('none');
    });

    it('KeyAlgorithm carries the values the server actually accepts', async () =>
    {
        // Read from the server's own list rather than transcribed, so an
        // algorithm added or withdrawn there moves the declaration with it.
        const { KEY_ALGORITHM } = await import('../../types');
        const declared = declaredEnums.find((entry) => entry.name === 'KeyAlgorithm');

        expect(declared?.values).toEqual([...KEY_ALGORITHM]);
    });

    it('every algorithm field references the enum rather than string', () =>
    {
        const algorithmFields = declaredTypes
            .flatMap((type) => type.fields.map((field) => ({ type: type.name, field })))
            .filter((entry) => entry.field.name === 'algorithm');

        expect(algorithmFields.length).toBeGreaterThan(0);

        for (const entry of algorithmFields)
        {
            expect(entry.field.type, `${entry.type}.algorithm`).toBe('KeyAlgorithm');
        }
    });

    it('KeyPlatform carries the values the server actually accepts', async () =>
    {
        const { KEY_PLATFORM } = await import('../../types');
        const declared = declaredEnums.find((entry) => entry.name === 'KeyPlatform');

        expect(declared?.values).toEqual([...KEY_PLATFORM]);
    });

    it('every platform field references the enum rather than string', () =>
    {
        // The routes take a platform through PlatformSchema and the columns are
        // bounded by the same list, so `string` described a wider server than the
        // one that is here — the understatement `algorithm` carried before 0.6.0.
        const platformFields = declaredTypes
            .flatMap((type) => type.fields.map((field) => ({ type: type.name, field })))
            .filter((entry) => entry.field.name === 'platform');

        expect(platformFields.length).toBeGreaterThan(0);

        for (const entry of platformFields)
        {
            expect(entry.field.type, `${entry.type}.platform`).toBe('KeyPlatform');
        }
    });

    it('the grammar does not tell a consumer what to do with a value outside a set', () =>
    {
        // A contract states what the server sends. How a decoder survives a set
        // that grew is the consumer's decision, and a set is not promised closed:
        // an algorithm can be withdrawn for a weakness found after this was written.
        const grammar = bundle.typeGrammar as Record<string, string>;

        expect(grammar.enumRule).not.toMatch(/decode failure/i);
        expect(grammar.enumRule).toContain('the consumer\'s decision');
        expect(grammar.enumRule).toContain('no set is promised to stay as it is');
    });

    it('every declared enum states values that are non-empty and unique', () =>
    {
        for (const declared of declaredEnums)
        {
            expect(declared.values.length, `${declared.name} has no values`).toBeGreaterThan(0);
            expect(new Set(declared.values).size, `${declared.name} repeats a value`).toBe(declared.values.length);

            for (const value of declared.values)
            {
                expect(typeof value, `${declared.name} value ${String(value)}`).toBe('string');
            }
        }
    });

    it('no enum name collides with a type name', () =>
    {
        for (const declared of declaredEnums)
        {
            expect(declaredNames, `enum ${declared.name}`).not.toContain(declared.name);
        }
    });

    it('no field uses a bracket array spelling', () =>
    {
        for (const type of declaredTypes)
        {
            for (const field of type.fields)
            {
                expect(field.type, `${type.name}.${field.name}`).not.toMatch(/\[\]$/);
            }
        }
    });

    it('every field type resolves to a scalar, an array of one, or a declared type', () =>
    {
        for (const type of declaredTypes)
        {
            for (const field of type.fields)
            {
                expect(resolvable(field.type), `${type.name}.${field.name} is "${field.type}"`).toBe(true);
            }
        }
    });
});

describe('declared request types match the decoders', () =>
{
    for (const [typeName, decode] of Object.entries(DECODERS))
    {
        it(`${typeName}: a value with every declared field decodes`, () =>
        {
            expect(() => decode(sampleOf(typeName))).not.toThrow();
        });

        it(`${typeName}: dropping a required field is refused`, () =>
        {
            for (const field of typeNamed(typeName).fields.filter((f) => !f.optional))
            {
                const value = sampleOf(typeName);
                value.delete(field.name);
                expect(() => decode(value), `${field.name} must be required`).toThrow(ContractTypeError);
            }
        });

        it(`${typeName}: omitting the optional fields still decodes`, () =>
        {
            expect(() => decode(sampleOf(typeName, (field) => !field.optional))).not.toThrow();
        });

        it(`${typeName}: a field the type does not declare is refused`, () =>
        {
            const value = sampleOf(typeName);
            value.set('fieldTheContractNeverDeclared', 'x');
            expect(() => decode(value)).toThrow(ContractTypeError);
        });

        it(`${typeName}: a declared integer will not accept a string`, () =>
        {
            for (const field of typeNamed(typeName).fields.filter((f) => f.type === 'integer'))
            {
                const value = sampleOf(typeName);
                value.set(field.name, 'not an integer');
                expect(() => decode(value), `${field.name} must be an integer`).toThrow(ContractTypeError);
            }
        });
    }
});

describe('declared response types match the encoders', () =>
{
    function keysOf(encoded: CanonicalValue): string[]
    {
        if (!(encoded instanceof Map))
        {
            throw new Error('an encoder produced something other than an object');
        }

        return [...encoded.keys()];
    }

    function requiredNames(typeName: string): string[]
    {
        return typeNamed(typeName).fields.filter((field) => !field.optional).map((field) => field.name);
    }

    function allNames(typeName: string): string[]
    {
        return typeNamed(typeName).fields.map((field) => field.name);
    }

    it('HandshakeResponse', () =>
    {
        expect(keysOf(encodeHandshakeResponse('s', 1n))).toEqual(allNames('HandshakeResponse'));
    });

    it('EchoResponse', () =>
    {
        expect(keysOf(encodeEchoResponse('m', 1n, 2n))).toEqual(allNames('EchoResponse'));
    });

    it('ListItemsResponse carries only the required fields when the cursor is absent', () =>
    {
        expect(keysOf(encodeListItemsResponse([], null))).toEqual(requiredNames('ListItemsResponse'));
    });

    it('ListItemsResponse carries the optional cursor when there is one', () =>
    {
        expect(keysOf(encodeListItemsResponse([], 'next'))).toEqual(allNames('ListItemsResponse'));
    });

    it('Item matches what the list encoder emits per element', () =>
    {
        const encoded = encodeListItemsResponse([{ id: 'a', name: 'b', updatedAtMillis: 1n }], null);
        const items = (encoded as Map<string, CanonicalValue>).get('items');
        expect(keysOf((items as CanonicalValue[])[0])).toEqual(allNames('Item'));
    });
});

describe('the native sign-in profile is the schema /native validates (#150)', () =>
{
    const profileName = OAuthNativeProfileSchema.properties.name;

    it('OauthNativeRequest carries profile as an optional OauthNativeProfile', () =>
    {
        expect(typeNamed('OauthNativeRequest').fields).toContainEqual(
            { name: 'profile', type: 'OauthNativeProfile', optional: true },
        );
    });

    it('OauthNativeProfile declares exactly the route schema\'s fields, each with its optionality', () =>
    {
        // The declaration is written by hand, so this holds it to the schema the
        // route validates. A field added to the route, or one made required,
        // fails here instead of leaving a generated client unable to send it.
        const required = new Set(OAuthNativeProfileSchema.required ?? []);
        const fromSchema = Object.entries(OAuthNativeProfileSchema.properties).map(([name, property]) => ({
            name,
            type: (property as { type: string }).type,
            optional: !required.has(name),
        }));

        expect(typeNamed('OauthNativeProfile').fields).toEqual(fromSchema);
    });

    it('the route bounds the name by nothing, so the contract states no bound', () =>
    {
        // The grammar has no way to state a length. A bound added to the route
        // refuses a value the contract still says is fine, so it fails here
        // until the contract can carry it.
        expect(profileName).not.toHaveProperty('maxLength');
        expect(profileName).not.toHaveProperty('minLength');
    });
});

describe('the poll answer keeps a union inside a grammar that has none', () =>
{
    const poll = typeNamed('PollDeviceAuthResponse');
    const status = poll.fields.find((field) => field.name === 'status');
    const branchFields = poll.fields.filter((field) => field.name !== 'status');

    /** The bundle spelling of one TypeBox property, so the two are compared and never transcribed. */
    function grammarTypeOf(name: string, property: unknown): string
    {
        if (name === 'status')
        {
            return 'DeviceAuthPollStatus';
        }

        const declared = (property as { type?: string }).type;
        const literal = (property as { const?: unknown }).const !== undefined;
        if (!literal && (declared === 'integer' || declared === 'string' || declared === 'boolean'))
        {
            return declared;
        }

        // An enum-valued property arrives as a union of literals. It is named by
        // the declared enum holding exactly those values, so the route schema and
        // the bundle cannot be transcribed apart. `status` is special-cased above
        // only because its branch carries a single literal, not the whole set.
        // A union of one literal is that literal, as `KeyReach` is today.
        const { anyOf: literals, const: single } = property as { anyOf?: { const?: unknown }[]; const?: unknown };
        const values = literals?.map((entry) => entry.const) ?? (single === undefined ? undefined : [single]);
        const declaredEnum = values && CONTRACT_ENUMS.find((entry) =>
            entry.values.length === values.length && entry.values.every((value) => values.includes(value)));

        if (declaredEnum)
        {
            return declaredEnum.name;
        }

        throw new Error(`the route answers ${name} as a ${declared}, which this grammar has no name for`);
    }

    it('the declared fields are the route schema\'s fields, integer included', () =>
    {
        // The declaration is written by hand, so this is what holds it to the
        // schema the route actually answers with. A branch field added, renamed
        // or widened back to Type.Number fails here instead of being published
        // as an integer the server does not send — the grammar has no
        // floating-point scalar to publish it as.
        const fromSchema = new Map<string, string>();

        for (const branch of DeviceAuthPollResponseSchema.anyOf)
        {
            for (const [name, property] of Object.entries(branch.properties))
            {
                fromSchema.set(name, grammarTypeOf(name, property));
            }
        }

        expect(poll.fields.map((field) => field.name).sort()).toEqual([...fromSchema.keys()].sort());

        for (const field of poll.fields)
        {
            expect(field.type, `PollDeviceAuthResponse.${field.name}`).toBe(fromSchema.get(field.name));
        }
    });

    it('status is the one required field, and it references the declared enum', () =>
    {
        expect(status).toEqual({ name: 'status', type: 'DeviceAuthPollStatus', optional: false });
        expect(poll.fields.filter((field) => !field.optional)).toEqual([status]);
    });

    it('DeviceAuthPollStatus carries the two answers the service can send', () =>
    {
        // The declared values are the service's own union, not a transcription of
        // it: `satisfies` refuses a missing member and an invented one alike, so a
        // third poll branch stops this file compiling before it can reach a
        // consumer as a status nothing told it about. Same fence #167 put under
        // the signing vectors.
        const statuses = Object.keys(
            { pending: true, approved: true } satisfies Record<PollDeviceAuthResult['status'], true>,
        );
        const declared = (bundle.enums as { name: string; values: string[] }[])
            .find((entry) => entry.name === 'DeviceAuthPollStatus');

        expect(declared?.values).toEqual(statuses);
    });

    it('every branch field is optional, because the other status does not carry it', () =>
    {
        for (const field of branchFields)
        {
            expect(field.optional, `PollDeviceAuthResponse.${field.name}`).toBe(true);
        }
    });

    it('the approved branch is the login the approval produced, field for field', () =>
    {
        // pollDeviceAuthService spreads LoginResult into the approved answer, so
        // the two must not drift: a field added to login reaches this response.
        //
        // `challenge` is the exception and the only one. It belongs to the 202
        // branch of a sign-in, and a device-code approval cannot be a 202 — the
        // owner said yes on a device that is already signed in, which is itself
        // the second factor (#95). Declaring it here would publish a field the
        // approved branch can never carry.
        //
        // `keyReach` is the one field the other way (#524): it says what the key
        // a device link let in is held to, which only a link's collection can
        // narrow — no sign-in answers it, so `LoginResponse` does not declare it.
        const approved = branchFields.filter((field) => field.name !== 'intervalMillis' && field.name !== 'keyReach');
        const loginFields = typeNamed('LoginResponse').fields.filter((field) => field.name !== 'challenge');

        expect(approved.map((field) => field.name)).toEqual(loginFields.map((field) => field.name));

        for (const field of loginFields)
        {
            const branch = approved.find((entry) => entry.name === field.name);
            expect(branch?.type, `PollDeviceAuthResponse.${field.name}`).toBe(field.type);
        }
    });

    it('the bundle states which fields belong to which status', () =>
    {
        const device = bundle.deviceAuthorization as Record<string, string>;

        expect(device.pollStatusRule).toContain('no union type');
        expect(device.pollStatusRule).toContain('"pending" carries intervalMillis');
        expect(device.pollStatusRule).toContain('Read the branch from status');
    });

    it('pending is an answer, not a refusal, and no error code stands for it', () =>
    {
        // The one thing a flattened union could lose. A client that read pending
        // as an error would stop waiting at the moment the flow asks it to wait.
        const device = bundle.deviceAuthorization as Record<string, string>;
        const deviceCodes = (bundle.errors as { code: string }[])
            .map((error) => error.code)
            .filter((code) => code.startsWith('DeviceAuth'))
            .sort();

        expect(device.pendingRule).toContain('not a refusal');
        expect(device.pendingRule).toContain('waits intervalMillis');
        expect(deviceCodes).toEqual([
            'DeviceAuthAlreadyHandledError',
            'DeviceAuthDeniedError',
            'DeviceAuthExpiredError',
            'DeviceAuthNotFoundError',
        ]);
    });

    it('the wait ends on any error the poll can answer, not on a closed list of three', () =>
    {
        // The route answers more than the device-code refusals — a rate limit, a
        // malformed body, the account and key refusals the approved branch raises
        // while registering the parked key, and whatever is added after this was
        // written. A rule that named three would have a generated client read the
        // fourth as "keep polling" and wait out a code that will never move.
        const device = bundle.deviceAuthorization as Record<string, string>;
        const retryable = (bundle.errors as { code: string; retryable: boolean }[])
            .filter((error) => error.retryable)
            .map((error) => error.code);

        expect(device.pendingRule).toContain('an error response ends the wait');
        expect(device.pendingRule).toContain('codes this bundle does not list');
        expect(device.pendingRule).not.toContain('Only DeviceAuth');

        // The carve-outs the rule names have to be the ones the error list marks.
        expect(retryable).toEqual(['TooManyRequestsError', 'AccountBusyError']);
        expect(device.pendingRule).toContain('TooManyRequestsError and AccountBusyError are the two that do');
    });
});

describe('declared errors match the refusals', () =>
{
    const REFUSALS: Record<ClientProofErrorCode, () => ClientProofRefusal> = {
        PROOF_INVALID: () => ClientProofRefusal.proofInvalid(),
        PROOF_REPLAYED: () => ClientProofRefusal.proofReplayed(),
        PROOF_EXPIRED: () => ClientProofRefusal.proofExpired(),
        SESSION_REVOKED: () => ClientProofRefusal.sessionRevoked(),
        PROFILE_REJECTED: () => ClientProofRefusal.profileRejected(),
        CONTRACT_UNSUPPORTED: () => ClientProofRefusal.unroutable(),
    };

    const declared = bundle.errors as { code: string; httpStatus: number; retryable: boolean; surface: string }[];

    // 두 표면은 어휘가 다르다. 프로필 안의 거절은 여섯 코드로 닫혀 있고, REST 표면은 서버
    // 에러 클래스 이름을 그대로 쓴다. 한 목록에 같이 실리므로 surface로 갈라 검사한다.
    const proofErrors = declared.filter((error) => error.surface === 'clientProofV1');

    it('the bundle declares every code the server can answer with, and no other', () =>
    {
        expect(proofErrors.map((error) => error.code).sort()).toEqual(Object.keys(REFUSALS).sort());
    });

    it('every declared status is the status that code actually answers with', () =>
    {
        for (const error of proofErrors)
        {
            expect(REFUSALS[error.code as ClientProofErrorCode]().httpStatus, error.code).toBe(error.httpStatus);
        }
    });

    it('the REST surface carries its own vocabulary, never the six refusal codes', () =>
    {
        const restCodes = declared.filter((error) => error.surface === 'rest').map((error) => error.code);

        expect(restCodes.length).toBeGreaterThan(0);
        expect(restCodes.filter((code) => code in REFUSALS)).toEqual([]);
    });

    it('every declared error names the surface it can appear on', () =>
    {
        expect(declared.filter((error) => !['clientProofV1', 'rest'].includes(error.surface))).toEqual([]);
    });

    it('the four device refusals carry the status their error class carries', () =>
    {
        // Transcribed statuses are the place a wrong answer hides, so each one is
        // compared with what the class the service throws actually answers with.
        const thrown = [
            new DeviceAuthNotFoundError(),
            new DeviceAuthExpiredError(),
            new DeviceAuthAlreadyHandledError(),
            new DeviceAuthDeniedError(),
        ];

        for (const error of thrown)
        {
            const entry = declared.find((candidate) => candidate.code === error.name);

            expect(entry, error.name).toBeDefined();
            expect(entry?.httpStatus, error.name).toBe(error.statusCode);
            expect(entry?.surface, error.name).toBe('rest');
        }
    });

    it('the four device-link refusals carry the status their error class carries', () =>
    {
        // Added in 0.13.2 — the refusals a new device can meet on redeem and
        // poll — and wrong match in 0.13.3, once poll told it apart from a
        // refusal. The issuer-only ones (not redeemed, already handled) are not
        // on this surface, because the issuer's operations are not.
        const thrown = [
            new DeviceLinkNotFoundError(),
            new DeviceLinkExpiredError(),
            new DeviceLinkDeniedError(),
            new DeviceLinkWrongMatchError(),
        ];

        for (const error of thrown)
        {
            const entry = declared.find((candidate) => candidate.code === error.name);

            expect(entry, error.name).toBeDefined();
            expect(entry?.httpStatus, error.name).toBe(error.statusCode);
            expect(entry?.surface, error.name).toBe('rest');
        }

        expect(declared.map((error) => error.code).filter((code) => code.startsWith('DeviceLink')).sort()).toEqual([
            'DeviceLinkDeniedError',
            'DeviceLinkExpiredError',
            'DeviceLinkNotFoundError',
            'DeviceLinkWrongMatchError',
        ]);
    });

    it.each([
        [new KeyRevokedError()],
        [new AccountNotFoundError()],
    ])('B1: %s carries the status its error class carries, and is not core\'s UnauthorizedError code', (thrown) =>
    {
        // Added in 0.14.5. The session-ending admission refusals answer codes of
        // their own; the class still extends UnauthorizedError for an app's
        // instanceof, but the code a client matches is its own name.
        const entry = declared.find((candidate) => candidate.code === thrown.name);

        expect(entry).toBeDefined();
        expect(entry?.httpStatus).toBe(thrown.statusCode);
        expect(entry?.httpStatus).toBe(401);
        expect(entry?.retryable).toBe(false);
        expect(entry?.surface).toBe('rest');
        expect(thrown.name).not.toBe('UnauthorizedError');
    });

    it('the key-algorithm refusal carries the status its error class carries', () =>
    {
        // Added in 0.10.1. The class name is the code a client matches on, so the
        // two are compared rather than the string being transcribed twice.
        const thrown = new KeyAlgorithmMismatchError();
        const entry = declared.find((candidate) => candidate.code === thrown.name);

        expect(entry).toBeDefined();
        expect(entry?.httpStatus).toBe(thrown.statusCode);
        expect(entry?.httpStatus).toBe(400);
        expect(entry?.retryable).toBe(false);
        expect(entry?.surface).toBe('rest');
    });

    it('the link-only refusal carries the status its error class carries', () =>
    {
        // Added in 0.13.6 (#157), compared with its class for the same reason
        // as the key-algorithm refusal above.
        const thrown = new OAuthProviderLinkOnlyError();
        const entry = declared.find((candidate) => candidate.code === thrown.name);

        expect(entry).toBeDefined();
        expect(entry?.httpStatus).toBe(thrown.statusCode);
        expect(entry?.httpStatus).toBe(403);
        expect(entry?.retryable).toBe(false);
        expect(entry?.surface).toBe('rest');
    });

    it('the passkey-proof refusal carries the status its error class carries', () =>
    {
        // Added in 0.14.6: a bound account's device approval without a passkey
        // assertion made for it. Compared with its class for the key-algorithm
        // refusal's reason.
        const thrown = new PasskeyProofRequiredError();
        const entry = declared.find((candidate) => candidate.code === thrown.name);

        expect(entry).toBeDefined();
        expect(entry?.httpStatus).toBe(thrown.statusCode);
        expect(entry?.httpStatus).toBe(403);
        expect(entry?.retryable).toBe(false);
        expect(entry?.surface).toBe('rest');
    });

    it('#362: the password-change refusal carries the status its error class carries', () =>
    {
        // Added in 0.15.0: a session whose account must change its password.
        // Compared with its class for the key-algorithm refusal's reason.
        const thrown = new PasswordChangeRequiredError();
        const entry = declared.find((candidate) => candidate.code === thrown.name);

        expect(entry).toBeDefined();
        expect(entry?.httpStatus).toBe(thrown.statusCode);
        expect(entry?.httpStatus).toBe(403);
        expect(entry?.retryable).toBe(false);
        expect(entry?.surface).toBe('rest');
    });

    it('the app\'s sign-in refusal carries the status its error class carries', () =>
    {
        // Added in 0.14.7 (#361): an app's signIn.admit refused the sign-in.
        // Compared with its class for the key-algorithm refusal's reason.
        const thrown = new SignInRefusedError({ details: { code: 'LOCKED' } });
        const entry = declared.find((candidate) => candidate.code === thrown.name);

        expect(entry).toBeDefined();
        expect(entry?.httpStatus).toBe(thrown.statusCode);
        expect(entry?.httpStatus).toBe(403);
        expect(entry?.retryable).toBe(false);
        expect(entry?.surface).toBe('rest');
    });

    it('C2: the email-in-use refusal carries the status its error class carries', () =>
    {
        // Added in 0.13.7 (#156), compared with its class for the same reason
        // as the key-algorithm refusal above.
        const thrown = new OAuthEmailInUseError();
        const entry = declared.find((candidate) => candidate.code === thrown.name);

        expect(entry).toBeDefined();
        expect(entry?.httpStatus).toBe(thrown.statusCode);
        expect(entry?.httpStatus).toBe(409);
        expect(entry?.retryable).toBe(false);
        expect(entry?.surface).toBe('rest');
    });

    it('#308: the signup-disabled refusal carries the status its error class carries', () =>
    {
        // Added in 0.13.8 (#308), compared with its class for the same reason
        // as the key-algorithm refusal above.
        const thrown = new SignupDisabledError();
        const entry = declared.find((candidate) => candidate.code === thrown.name);

        expect(entry).toBeDefined();
        expect(entry?.httpStatus).toBe(thrown.statusCode);
        expect(entry?.httpStatus).toBe(403);
        expect(entry?.retryable).toBe(false);
        expect(entry?.surface).toBe('rest');
    });

    it.each([
        [new SecondFactorEnrolmentRequiredError(), 403, 'SECOND_FACTOR_ENROLMENT_REQUIRED'],
        [new SecondFactorMethodDisabledError(), 404, 'SECOND_FACTOR_METHOD_DISABLED'],
        [new SecondFactorRequiredError(), 409, 'SECOND_FACTOR_REQUIRED'],
    ])('#309: %s carries the status its error class carries', (thrown, status, code) =>
    {
        const entry = declared.find((candidate) => candidate.code === thrown.name);

        expect(entry).toBeDefined();
        expect(entry?.httpStatus).toBe(thrown.statusCode);
        expect(entry?.httpStatus).toBe(status);
        expect(thrown.code).toBe(code);
        expect(entry?.retryable).toBe(false);
        expect(entry?.surface).toBe('rest');
    });

    it('#308: the channel-disabled refusal carries the status its error class carries', () =>
    {
        // Added in 0.13.8 (#308) beside the signup-disabled refusal, compared
        // with its class for the same reason as the key-algorithm refusal above.
        const thrown = new ChannelDisabledError();
        const entry = declared.find((candidate) => candidate.code === thrown.name);

        expect(entry).toBeDefined();
        expect(entry?.httpStatus).toBe(thrown.statusCode);
        expect(entry?.httpStatus).toBe(404);
        expect(thrown.code).toBe('CHANNEL_DISABLED');
        expect(entry?.retryable).toBe(false);
        expect(entry?.surface).toBe('rest');
    });

    it('no device refusal is retryable: the same request cannot be answered differently', () =>
    {
        // Every one of them is a fact about the record, not about load. A client
        // that retried on them would poll a code that will never move.
        const deviceErrors = declared.filter((error) => error.code.startsWith('Device'));

        expect(deviceErrors).toHaveLength(8);

        for (const error of deviceErrors)
        {
            expect(error.retryable, error.code).toBe(false);
        }
    });
});

describe('declared wire mapping matches the reader', () =>
{
    const wire = bundle.wireMapping as { headers: Record<string, string>; headerOrder: string[]; requestContentType: string };

    it('header names are the ones admission reads', () =>
    {
        expect(wire.headers).toEqual({ ...CLIENT_PROOF_HEADERS });
    });

    it('headerOrder names every mapped field exactly once', () =>
    {
        expect([...wire.headerOrder].sort()).toEqual(Object.keys(CLIENT_PROOF_HEADERS).sort());
    });

    it('the content type is the one admission requires', () =>
    {
        expect(wire.requestContentType).toBe(CLIENT_PROOF_CONTENT_TYPE);
    });

    it('the proof header block does not absorb the identity headers', async () =>
    {
        // headerOrder is what a consumer builds a proven request from, and every
        // header named there is required. The identity headers are optional for
        // a caller that is not a deployed client, so they live in their own block.
        const { CLIENT_IDENTITY_HEADERS } = await import('../wire-headers');

        for (const name of Object.values(CLIENT_IDENTITY_HEADERS))
        {
            expect(Object.values(wire.headers)).not.toContain(name);
        }
    });
});

describe('the version each end announces', () =>
{
    const wire = bundle.wireMapping as Record<string, any>;

    it('the client identity headers are the ones the reader reads', async () =>
    {
        const { CLIENT_IDENTITY_HEADERS, CLIENT_KINDS } = await import('../wire-headers');

        expect(wire.clientIdentity.headers).toEqual({ ...CLIENT_IDENTITY_HEADERS });
        expect(wire.clientIdentity.kinds).toEqual([...CLIENT_KINDS]);
    });

    it('the server announcement headers are the ones the server writes', async () =>
    {
        const { SERVER_CONTRACT_HEADERS, serverContractHeaders } = await import('../wire-version');

        expect(wire.serverAnnouncement.headers).toEqual({ ...SERVER_CONTRACT_HEADERS });
        expect(Object.keys(serverContractHeaders()).sort())
            .toEqual(Object.values(SERVER_CONTRACT_HEADERS).sort());
    });

    it('states that the identity headers stay out of the proof input', async () =>
    {
        const { PROOF_INPUT_FIELDS } = await import('../proof');
        const { CLIENT_IDENTITY_HEADERS } = await import('../wire-headers');

        expect(wire.clientIdentity.proofRule).toContain('PROOF_INPUT_FIELDS');

        for (const name of Object.values(CLIENT_IDENTITY_HEADERS))
        {
            expect([...PROOF_INPUT_FIELDS]).not.toContain(name);
        }
    });

    it('states that the check reaches unproven operations too', () =>
    {
        // Enrollment and login carry no proof, and they are where a stale client
        // is met first. A rule that applied only to proven calls would never see it.
        expect(wire.clientIdentity.appliesTo).toContain('proven or not');
    });

    it('leaves the update decision to the client', () =>
    {
        expect(wire.serverAnnouncement.rule).toContain('the client\'s judgment');
        expect(JSON.stringify(wire.serverAnnouncement)).not.toMatch(/must update/i);
    });
});

describe('the compatibility policy is stated rather than inferred', () =>
{
    const policy = bundle.compatibilityPolicy as Record<string, string>;

    it('this contract is all-or-nothing', () =>
    {
        expect(policy.policy).toBe('allOrNothing');
    });

    it('names the other policy an app contract uses, so the two cannot be confused', () =>
    {
        expect(policy.contrast).toContain('perOperation');
    });
});

describe('declared proof rules match the implementation', () =>
{
    const profile = bundle.clientProofV1 as {
        proofInput: { fields: string[]; separator: string };
        signature: Record<string, string>;
        replayWindowMillis: number;
    };

    it('the contract line is the revision that declares a narrowed device link\'s answers (0.16.0, after the required password change\'s 0.15.0)', () =>
    {
        expect(bundle.contractVersion).toBe('0.16.0');
    });

    it('the supported range floor is the current minor, as the 0.x rule has it', () =>
    {
        // Under 0.x this contract carries a surface addition in the minor, and
        // the range's floor is mechanically that minor's `.0`. 0.13.0 moves it
        // for the strongest form of the reason: a sign-in's login fields became
        // optional, so a 0.12.x consumer would reject a 202 outright rather than
        // merely not know about a new field. 0.14.0 moves it on 0.11.0's rule:
        // fields the server sends, which every generated decoder meets. 0.15.0
        // moves it on the same rule: OauthNativeResponse.passwordChangeRequired.
        // 0.16.0 moves it on the same rule: a narrowed device link's answers.
        expect(bundle.supportedRange).toBe('>=0.16.0 <0.17.0');
    });

    it('states the rule that binds a native id_token to the key it enrolls', () =>
    {
        const enrollment = bundle.nativeEnrollment as Record<string, string>;

        expect(enrollment.appliesTo).toBe('auth.oauth.native');
        expect(enrollment.nonceRule).toContain('fingerprint');
        expect(enrollment.appleVariant).toContain('sha256hex(fingerprint)');
    });

    it('the signature section states the algorithm, wire encoding and key representation; mac is gone', async () =>
    {
        const { PROOF_SIGNATURE_BYTES, PROOF_SIGNATURE_HEX_LENGTH } = await import('../proof');
        expect(profile.signature.algorithm).toBe('ECDSA P-256 with SHA-256');
        expect(profile.signature.encoding).toContain(`${PROOF_SIGNATURE_BYTES} bytes`);
        expect(profile.signature.encoding).toContain(`${PROOF_SIGNATURE_HEX_LENGTH} hex characters`);
        expect(profile.signature.publicKey).toContain('SPKI DER, base64');
        expect(profile.signature.derRule).toContain('rejected');
        expect(bundle.clientProofV1).not.toHaveProperty('mac');
    });

    it('the proof-input field list is the one the MAC is taken over', async () =>
    {
        const { PROOF_INPUT_FIELDS, PROOF_INPUT_SEPARATOR } = await import('../proof');
        expect(profile.proofInput.fields).toEqual([...PROOF_INPUT_FIELDS]);
        expect(profile.proofInput.separator).toBe(PROOF_INPUT_SEPARATOR);
    });

    it('the replay window is the implemented default', async () =>
    {
        const { DEFAULT_REPLAY_WINDOW_MILLIS } = await import('../proof');
        expect(profile.replayWindowMillis).toBe(DEFAULT_REPLAY_WINDOW_MILLIS);
    });
});
