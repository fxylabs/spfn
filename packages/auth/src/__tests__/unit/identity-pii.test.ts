/**
 * @spfn/auth - Zero-Dependency IdentityPiiPort Unit Tests (#523)
 */

import { createHmac } from 'node:crypto';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { NotFoundError, ValidationError } from '@spfn/core/errors';

vi.mock('@spfn/core/middleware', async (importOriginal) =>
{
    const actual = await importOriginal<typeof import('@spfn/core/middleware')>();

    return {
        ...actual,
        getClientIp: () => '198.51.100.42',
    };
});

import {
    advisoryLockKeysFromDigest,
    backfillIdentityPiiEmails,
    configureAuth,
    configureIdentityPii,
    createAuthLifecycle,
    DEFAULT_IDENTITY_PII_BACKFILL_BATCH_SIZE,
    destroyIdentityPiiSubjectBestEffort,
    formatDigestTarget,
    getIdentityPiiConfig,
    IDENTITY_PII_EMAIL_BACKFILL_METADATA_KEY,
    isDigestTarget,
    isEmailPiiToken,
    matchesVerificationTokenEmailTarget,
    PlaintextEmailDisallowedError,
    resetIdentityPiiConfig,
    resolveStoredEmailPlaintext,
    safeLookupDigestForAuthEmail,
    verifyIdentityPiiZeroPlaintext,
    type IdentityPiiAccessor,
    type IdentityPiiConfig,
    type IdentityPiiOption,
    type IdentityPiiPort,
} from '@/server';
import { byIpAndAccount, byIpAndTarget } from '@/server/lib/rate-limit-keys';
import { createVerificationToken, validateVerificationToken } from '@/server/services/verification.service';

const SAMPLE_TOKEN = 'val_e_0123456789abcdefghjkmnpqrs';
const SAMPLE_DIGEST = Buffer.from('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 'hex');

function createMockPort(overrides: Partial<IdentityPiiPort> = {}): IdentityPiiPort
{
    return {
        formatUserActorId: vi.fn((userId: number | string) => `user:${userId}`),
        parseUserActorId: vi.fn((actorId: string | null | undefined) =>
            actorId?.startsWith('user:') ? actorId.slice(5) : null),
        lookupDigestForAuthEmail: vi.fn(async (email: string) =>
            createHmac('sha256', 'test-lookup-key').update(email).digest()),
        protectAccountEmail: vi.fn(async ({ email, subjectId }) => ({
            subjectId: subjectId ?? 'sub_0123456789abcdefghjkmnpqrs',
            emailToken: SAMPLE_TOKEN,
            lookupDigest: createHmac('sha256', 'test-lookup-key').update(email).digest(),
        })),
        openAccountEmailForSend: vi.fn(async (token: string) =>
            token === SAMPLE_TOKEN ? 'alice@example.com' : null),
        destroyAccountSubject: vi.fn(async () => ({
            destructionRecordId: 1,
            destroyedTokens: [SAMPLE_TOKEN],
        })),
        ...overrides,
    };
}

function jsonContext(body: unknown): Context
{
    return {
        req: {
            json: async () => body,
        },
    } as unknown as Context;
}

describe('IdentityPiiPort unit invariants (#523)', () =>
{
    const previousSecret = process.env.SPFN_AUTH_VERIFICATION_TOKEN_SECRET;

    beforeEach(() =>
    {
        resetIdentityPiiConfig();
        process.env.SPFN_AUTH_VERIFICATION_TOKEN_SECRET = 'unit-test-verification-secret-32chars!';
    });

    afterEach(() =>
    {
        resetIdentityPiiConfig();
        if (previousSecret === undefined)
        {
            delete process.env.SPFN_AUTH_VERIFICATION_TOKEN_SECRET;
        }
        else
        {
            process.env.SPFN_AUTH_VERIFICATION_TOKEN_SECRET = previousSecret;
        }
    });

    describe('@spfn/auth/server public surface', () =>
    {
        it('re-exports IdentityPiiPort runtime helpers and migration functions', () =>
        {
            expect(typeof configureIdentityPii).toBe('function');
            expect(typeof getIdentityPiiConfig).toBe('function');
            expect(typeof resetIdentityPiiConfig).toBe('function');
            expect(typeof isEmailPiiToken).toBe('function');
            expect(typeof isDigestTarget).toBe('function');
            expect(typeof formatDigestTarget).toBe('function');
            expect(typeof backfillIdentityPiiEmails).toBe('function');
            expect(typeof verifyIdentityPiiZeroPlaintext).toBe('function');
            expect(IDENTITY_PII_EMAIL_BACKFILL_METADATA_KEY).toBe('auth:identity_pii_email_backfill');

            // Compile-time positive and negative surface checks for re-exported types
            const accessor: IdentityPiiAccessor = { actorId: 'user:1', userId: 1, sessionKeyId: 'k1', address: '127.0.0.1' };
            const port: IdentityPiiPort = createMockPort();
            const config: IdentityPiiConfig = { port, strictTokenOnly: false, autoBackfillOnBoot: true, backfillBatchSize: 50 };
            const option: IdentityPiiOption = Math.random() > 2 ? port : config;
            expectTypeOf(port).toMatchTypeOf<IdentityPiiOption>();
            expectTypeOf(config).toMatchTypeOf<IdentityPiiOption>();
            expectTypeOf({}).not.toMatchTypeOf<IdentityPiiPort>();
            expectTypeOf({ formatUserActorId: (id: number) => String(id) }).not.toMatchTypeOf<IdentityPiiPort>();
            expectTypeOf({ port: {} }).not.toMatchTypeOf<IdentityPiiConfig>();
            expectTypeOf({ port, strictTokenOnly: 'yes' }).not.toMatchTypeOf<IdentityPiiConfig>();
            expect(accessor.actorId).toBe('user:1');
            expect(option).toBeDefined();
        });
    });

    describe('configureIdentityPii & backfillBatchSize bounds', () =>
    {
        it('accepts a direct IdentityPiiPort (plain or frozen) with Stage 1/2 defaults', () =>
        {
            const port = Object.freeze(createMockPort());
            configureIdentityPii(port);

            const resolved = getIdentityPiiConfig();
            expect(resolved).toEqual({
                port,
                strictTokenOnly: false,
                autoBackfillOnBoot: true,
                backfillBatchSize: DEFAULT_IDENTITY_PII_BACKFILL_BATCH_SIZE,
            });
            expect(Object.isFrozen(resolved)).toBe(true);
        });

        it('accepts IdentityPiiConfig via createAuthLifecycle and configureAuth, and leaves config intact on undefined', () =>
        {
            const port = createMockPort();
            createAuthLifecycle({
                identityPii: {
                    port,
                    strictTokenOnly: true,
                    autoBackfillOnBoot: false,
                    backfillBatchSize: 250,
                },
            });

            expect(getIdentityPiiConfig()).toEqual({
                port,
                strictTokenOnly: true,
                autoBackfillOnBoot: false,
                backfillBatchSize: 250,
            });

            // Omitting option leaves active configuration unchanged
            configureIdentityPii(undefined);
            expect(getIdentityPiiConfig()?.backfillBatchSize).toBe(250);

            // Explicit undefined on configureAuth resets it
            configureAuth({ identityPii: undefined });
            expect(getIdentityPiiConfig()).toBeNull();
        });

        it.each([
            0,
            -1,
            -100,
            1001,
            10_000,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
            1.5,
            '100' as unknown as number,
        ])('throws RangeError immediately when backfillBatchSize is %s', (invalidBatchSize) =>
        {
            const port = createMockPort();

            expect(() =>
                configureIdentityPii({
                    port,
                    backfillBatchSize: invalidBatchSize,
                })).toThrow(RangeError);
            expect(getIdentityPiiConfig()).toBeNull();
        });

        it('accepts boundary backfillBatchSize values 1 and 1000', () =>
        {
            const port = createMockPort();

            configureIdentityPii({ port, backfillBatchSize: 1 });
            expect(getIdentityPiiConfig()?.backfillBatchSize).toBe(1);

            configureIdentityPii({ port, backfillBatchSize: 1000 });
            expect(getIdentityPiiConfig()?.backfillBatchSize).toBe(1000);
        });

        it.each([0, -5, 1001, Number.NaN, 2.5])(
            'throws RangeError from backfillIdentityPiiEmails when batchSize is %s',
            async (invalidBatchSize) =>
            {
                configureIdentityPii(createMockPort());

                await expect(backfillIdentityPiiEmails({ batchSize: invalidBatchSize }))
                    .rejects.toThrow(RangeError);
            },
        );

        it('throws TypeError when port is incomplete or boolean flags are invalid', () =>
        {
            expect(() => configureIdentityPii({ port: {} as IdentityPiiPort })).toThrow(TypeError);
            expect(() => configureIdentityPii({
                port: createMockPort(),
                strictTokenOnly: 'yes' as unknown as boolean,
            })).toThrow(TypeError);
            expect(() => configureIdentityPii({
                port: createMockPort(),
                autoBackfillOnBoot: 1 as unknown as boolean,
            })).toThrow(TypeError);
        });
    });

    describe('token & digest format helpers', () =>
    {
        it('validates val_e_<26 Crockford base32> tokens strictly', () =>
        {
            expect(isEmailPiiToken(SAMPLE_TOKEN)).toBe(true);
            expect(isEmailPiiToken('val_e_zzzzzzzzzzzzzzzzzzzzzzzzzz')).toBe(true);

            // Rejects non-email token kinds, wrong length, uppercase, Crockford excluded letters (i, l, o, u), and emails
            expect(isEmailPiiToken('val_p_0123456789abcdefghjkmnpqrs')).toBe(false);
            expect(isEmailPiiToken('val_e_0123456789abcdefghjkmnpqr')).toBe(false);
            expect(isEmailPiiToken('val_e_0123456789abcdefghjkmnpqrst')).toBe(false);
            expect(isEmailPiiToken('val_e_0123456789ABCDEFGHJKMNPQRS')).toBe(false);
            expect(isEmailPiiToken('val_e_0123456789abcdefghjkmnpqri')).toBe(false);
            expect(isEmailPiiToken('val_e_0123456789abcdefghjkmnpqrl')).toBe(false);
            expect(isEmailPiiToken('val_e_0123456789abcdefghjkmnpqro')).toBe(false);
            expect(isEmailPiiToken('val_e_0123456789abcdefghjkmnpqru')).toBe(false);
            expect(isEmailPiiToken('alice@example.com')).toBe(false);
            expect(isEmailPiiToken('')).toBe(false);
            expect(isEmailPiiToken(null)).toBe(false);
            expect(isEmailPiiToken(undefined)).toBe(false);
        });

        it('formats and validates ed1:<64 hex> digest targets and deterministic advisory lock keys', () =>
        {
            const formatted = formatDigestTarget(SAMPLE_DIGEST);
            expect(formatted).toBe(`ed1:${SAMPLE_DIGEST.toString('hex')}`);
            expect(isDigestTarget(formatted)).toBe(true);
            expect(isDigestTarget('ed1:0123')).toBe(false);
            expect(isDigestTarget('alice@example.com')).toBe(false);
            expect(isDigestTarget(null)).toBe(false);

            const [k1, k2] = advisoryLockKeysFromDigest(SAMPLE_DIGEST);
            expect(Number.isInteger(k1)).toBe(true);
            expect(Number.isInteger(k2)).toBe(true);
            expect(advisoryLockKeysFromDigest(SAMPLE_DIGEST)).toEqual([k1, k2]);
        });

        it('matches verification token email targets across unconfigured, Stage 1-2, and Stage 3 modes', () =>
        {
            const digestTarget = formatDigestTarget(SAMPLE_DIGEST);

            // Unconfigured: plaintext match only; rejects ed1:<hex>, val_e_*, and empty strings
            expect(matchesVerificationTokenEmailTarget('alice@example.com', 'alice@example.com', SAMPLE_DIGEST)).toBe(true);
            expect(matchesVerificationTokenEmailTarget(digestTarget, 'alice@example.com', SAMPLE_DIGEST)).toBe(false);
            expect(matchesVerificationTokenEmailTarget(digestTarget, digestTarget, null)).toBe(false);
            expect(matchesVerificationTokenEmailTarget(SAMPLE_TOKEN, SAMPLE_TOKEN, null)).toBe(false);
            expect(matchesVerificationTokenEmailTarget('', '', null)).toBe(false);

            // Stage 1-2 (strictTokenOnly: false): accepts ed1:<hex> AND rolling-upgrade plaintext token,
            // but NEVER allows ed1:<hex> === ed1:<hex> or val_e_* === val_e_* token confusion!
            configureIdentityPii({ port: createMockPort(), strictTokenOnly: false });
            expect(matchesVerificationTokenEmailTarget(digestTarget, 'alice@example.com', SAMPLE_DIGEST)).toBe(true);
            expect(matchesVerificationTokenEmailTarget('alice@example.com', 'alice@example.com', SAMPLE_DIGEST)).toBe(true);
            expect(matchesVerificationTokenEmailTarget('bob@example.com', 'alice@example.com', SAMPLE_DIGEST)).toBe(false);
            expect(matchesVerificationTokenEmailTarget(digestTarget, digestTarget, null)).toBe(false);
            expect(matchesVerificationTokenEmailTarget(digestTarget, digestTarget, SAMPLE_DIGEST)).toBe(false);
            expect(matchesVerificationTokenEmailTarget(SAMPLE_TOKEN, 'alice@example.com', SAMPLE_DIGEST)).toBe(false);
            expect(matchesVerificationTokenEmailTarget(digestTarget, SAMPLE_TOKEN, SAMPLE_DIGEST)).toBe(false);

            // Stage 3 (strictTokenOnly: true): accepts ed1:<hex> matched against lookupDigest ONLY
            configureIdentityPii({ port: createMockPort(), strictTokenOnly: true });
            expect(matchesVerificationTokenEmailTarget(digestTarget, 'alice@example.com', SAMPLE_DIGEST)).toBe(true);
            expect(matchesVerificationTokenEmailTarget('alice@example.com', 'alice@example.com', SAMPLE_DIGEST)).toBe(false);
            expect(matchesVerificationTokenEmailTarget(digestTarget, digestTarget, SAMPLE_DIGEST)).toBe(false);
        });

        it('rejects malformed verificationToken JWT claims (empty target, invalid targetType, non-positive codeId)', () =>
        {
            const validToken = createVerificationToken({
                target: formatDigestTarget(SAMPLE_DIGEST),
                targetType: 'email',
                purpose: 'registration',
                codeId: 42,
            });
            expect(validateVerificationToken(validToken)).toMatchObject({
                target: formatDigestTarget(SAMPLE_DIGEST),
                targetType: 'email',
                purpose: 'registration',
                codeId: 42,
            });

            for (const invalidPayload of [
                { target: '', targetType: 'email', purpose: 'registration', codeId: 42 },
                { target: 'alice@example.com', targetType: 'sms', purpose: 'registration', codeId: 42 },
                { target: 'alice@example.com', targetType: 'email', purpose: '', codeId: 42 },
                { target: 'alice@example.com', targetType: 'email', purpose: 'registration', codeId: 0 },
                { target: 'alice@example.com', targetType: 'email', purpose: 'registration', codeId: -1 },
                { target: 'alice@example.com', targetType: 'email', purpose: 'registration', codeId: 1.5 },
                { target: 'alice@example.com', targetType: 'email', purpose: 'registration', codeId: '42' },
            ])
            {
                const forged = createVerificationToken(invalidPayload as unknown as Parameters<typeof createVerificationToken>[0]);
                expect(validateVerificationToken(forged)).toBeNull();
            }
        });

        it('destroyIdentityPiiSubjectBestEffort ignores 404/NotFoundError and nullish ids, but rethrows 5xx faults', async () =>
        {
            const noopPort = createMockPort();
            await expect(destroyIdentityPiiSubjectBestEffort(noopPort, null, 'test')).resolves.toBeUndefined();
            await expect(destroyIdentityPiiSubjectBestEffort(noopPort, '', 'test')).resolves.toBeUndefined();
            expect(noopPort.destroyAccountSubject).not.toHaveBeenCalled();

            const notFoundPort = createMockPort({
                destroyAccountSubject: vi.fn(async () =>
                {
                    throw new NotFoundError({ message: 'Subject already destroyed', resource: 'Subject' });
                }),
            });
            await expect(destroyIdentityPiiSubjectBestEffort(notFoundPort, 'sub_gone', 'test')).resolves.toBeUndefined();

            const status404Port = createMockPort({
                destroyAccountSubject: vi.fn(async () =>
                {
                    throw Object.assign(new Error('Not found'), { statusCode: 404 });
                }),
            });
            await expect(destroyIdentityPiiSubjectBestEffort(status404Port, 'sub_gone_404', 'test')).resolves.toBeUndefined();

            const kmsFault = new Error('KMS destroy failed');
            const brokenPort = createMockPort({
                destroyAccountSubject: vi.fn(async () =>
                {
                    throw kmsFault;
                }),
            });
            await expect(destroyIdentityPiiSubjectBestEffort(brokenPort, 'sub_live', 'test')).rejects.toBe(kmsFault);
        });
    });

    describe('safeLookupDigestForAuthEmail', () =>
    {
        it('returns null when unconfigured', async () =>
        {
            expect(await safeLookupDigestForAuthEmail('alice@example.com')).toBeNull();
        });

        it.each([
            '',
            '   ',
            'not-an-email',
            'missing-tld@localhost',
            '@example.com',
            'alice@',
            'alice@@example.com',
            'alice smith@example.com',
            'alice\u0000@example.com',
            SAMPLE_TOKEN,
            `  ${SAMPLE_TOKEN.toUpperCase()}  `,
        ])('returns null without calling port.lookupDigestForAuthEmail for %j', async (input) =>
        {
            const lookupSpy = vi.fn(async () => SAMPLE_DIGEST);
            configureIdentityPii(createMockPort({ lookupDigestForAuthEmail: lookupSpy }));

            const result = await safeLookupDigestForAuthEmail(input);

            expect(result).toBeNull();
            expect(lookupSpy).not.toHaveBeenCalled();
        });

        it('normalizes NFC + trim + lowercase before calling port.lookupDigestForAuthEmail', async () =>
        {
            const lookupSpy = vi.fn(async () => SAMPLE_DIGEST);
            configureIdentityPii(createMockPort({ lookupDigestForAuthEmail: lookupSpy }));

            // 'e\u0301' (NFD) normalizes to '\u00e9' (NFC)
            const result = await safeLookupDigestForAuthEmail('  Cafe\u0301.User@Example.COM  ');

            expect(result).toEqual(SAMPLE_DIGEST);
            expect(lookupSpy).toHaveBeenCalledTimes(1);
            expect(lookupSpy).toHaveBeenCalledWith('caf\u00e9.user@example.com');
        });

        it('catches ValidationError / 400 from port.lookupDigestForAuthEmail and returns null, but rethrows 5xx faults', async () =>
        {
            const validationPort = createMockPort({
                lookupDigestForAuthEmail: vi.fn(async () =>
                {
                    throw new ValidationError({ message: 'Invalid email address' });
                }),
            });
            configureIdentityPii(validationPort);
            expect(await safeLookupDigestForAuthEmail('bad..dots@example.com')).toBeNull();

            const status400Port = createMockPort({
                lookupDigestForAuthEmail: vi.fn(async () =>
                {
                    throw Object.assign(new Error('CustodyInvalidError'), { statusCode: 400 });
                }),
            });
            configureIdentityPii(status400Port);
            expect(await safeLookupDigestForAuthEmail('bad..dots@example.com')).toBeNull();

            const kmsFailure = new Error('KMS unreachable');
            const brokenPort = createMockPort({
                lookupDigestForAuthEmail: vi.fn(async () =>
                {
                    throw kmsFailure;
                }),
            });
            configureIdentityPii(brokenPort);
            await expect(safeLookupDigestForAuthEmail('alice@example.com')).rejects.toBe(kmsFailure);
        });
    });

    describe('resolveStoredEmailPlaintext', () =>
    {
        it('returns null on empty/nullish values and passes through stored value when unconfigured', async () =>
        {
            expect(await resolveStoredEmailPlaintext(null)).toBeNull();
            expect(await resolveStoredEmailPlaintext(undefined)).toBeNull();
            expect(await resolveStoredEmailPlaintext('')).toBeNull();
            expect(await resolveStoredEmailPlaintext('Alice@Example.com')).toBe('Alice@Example.com');
        });

        it('opens val_e_* tokens through port.openAccountEmailForSend forwarding options', async () =>
        {
            const openSpy = vi.fn(async () => 'alice@example.com');
            configureIdentityPii(createMockPort({ openAccountEmailForSend: openSpy }));

            const accessor: IdentityPiiAccessor = { actorId: 'user:7', address: '198.51.100.42' };
            const opened = await resolveStoredEmailPlaintext(SAMPLE_TOKEN, {
                recordSend: true,
                accessor,
                reason: 'signup_link',
            });

            expect(opened).toBe('alice@example.com');
            expect(openSpy).toHaveBeenCalledWith(SAMPLE_TOKEN, {
                recordSend: true,
                accessor,
                reason: 'signup_link',
            });
        });

        it('folds legacy plaintext email during Stage 1-2 (!strictTokenOnly)', async () =>
        {
            const openSpy = vi.fn(async () => null);
            configureIdentityPii({
                port: createMockPort({ openAccountEmailForSend: openSpy }),
                strictTokenOnly: false,
            });

            const resolved = await resolveStoredEmailPlaintext('  Legacy.User@Example.COM  ');
            expect(resolved).toBe('legacy.user@example.com');
            expect(openSpy).not.toHaveBeenCalled();
        });

        it('throws PlaintextEmailDisallowedError without quoting or leaking the email when strictTokenOnly is true', async () =>
        {
            configureIdentityPii({
                port: createMockPort(),
                strictTokenOnly: true,
            });

            const secretAddress = 'sensitive-ceo-address@corp.example.com';
            let caught: unknown;
            try
            {
                await resolveStoredEmailPlaintext(secretAddress);
            }
            catch (error)
            {
                caught = error;
            }

            expect(caught).toBeInstanceOf(PlaintextEmailDisallowedError);
            const err = caught as Error;
            expect(err.message).not.toContain(secretAddress);
            expect(err.message).not.toContain('sensitive-ceo-address');
            expect(err.message).not.toContain('corp.example.com');
            expect(err.stack ?? '').not.toContain(secretAddress);
        });
    });

    describe('rate-limit-keys PII protection', () =>
    {
        it('returns plaintext email dimensions when identityPii is unconfigured', async () =>
        {
            const acctDims = await byIpAndAccount({ ipLimit: 30 })(jsonContext({ email: '  Alice@Example.COM ' }));
            expect(acctDims).toEqual([
                { key: 'ip:198.51.100.42', limit: 30 },
                'acct:email:alice@example.com',
            ]);

            const targetDims = await byIpAndTarget({ ipLimit: 20 })(
                jsonContext({ target: '  Alice@Example.COM ', targetType: 'email' }),
            );
            expect(targetDims).toEqual([
                { key: 'ip:198.51.100.42', limit: 20 },
                'tgt:email:alice@example.com',
            ]);
        });

        it('returns keyed HMAC-SHA256 email-h1 dimensions without raw email when identityPii is configured', async () =>
        {
            configureIdentityPii(createMockPort());

            const expectedHmac = createHmac('sha256', 'unit-test-verification-secret-32chars!')
                .update('alice@example.com')
                .digest('hex');

            const acctUpper = await byIpAndAccount({ ipLimit: 30 })(jsonContext({ email: '  Alice@Example.COM ' }));
            const acctLower = await byIpAndAccount({ ipLimit: 30 })(jsonContext({ email: 'alice@example.com' }));

            expect(acctUpper).toEqual([
                { key: 'ip:198.51.100.42', limit: 30 },
                `acct:email-h1:${expectedHmac}`,
            ]);
            expect(acctLower[1]).toBe(acctUpper[1]);
            expect(String(acctUpper[1])).not.toContain('alice');
            expect(String(acctUpper[1])).not.toContain('example.com');

            const targetEmail = await byIpAndTarget()(jsonContext({ target: 'Alice@Example.COM', targetType: 'email' }));
            expect(targetEmail[1]).toBe(`tgt:email-h1:${expectedHmac}`);
            expect(String(targetEmail[1])).not.toContain('alice');

            const targetUntypedEmail = await byIpAndTarget()(jsonContext({ target: 'Alice@Example.COM' }));
            expect(targetUntypedEmail[1]).toBe(`tgt:target-h1:${expectedHmac}`);

            // Phone dimensions remain untouched, while pre-validation mismatched fields containing '@' are hashed!
            const acctPhone = await byIpAndAccount()(jsonContext({ phone: ' +821012345678 ' }));
            expect(acctPhone[1]).toBe('acct:phone:+821012345678');

            const targetPhone = await byIpAndTarget()(jsonContext({ target: '+821012345678', targetType: 'phone' }));
            expect(targetPhone[1]).toBe('tgt:phone:+821012345678');

            const spoofedPhoneWithAt = await byIpAndAccount()(jsonContext({ phone: 'Alice@Example.COM' }));
            expect(spoofedPhoneWithAt[1]).toBe(`acct:phone-h1:${expectedHmac}`);
            expect(String(spoofedPhoneWithAt[1])).not.toContain('@');
            expect(String(spoofedPhoneWithAt[1])).not.toContain('alice');

            const spoofedTargetAsPhone = await byIpAndTarget()(
                jsonContext({ target: 'Alice@Example.COM', targetType: 'phone' }),
            );
            expect(spoofedTargetAsPhone[1]).toBe(`tgt:target-h1:${expectedHmac}`);
            expect(String(spoofedTargetAsPhone[1])).not.toContain('@');
            expect(String(spoofedTargetAsPhone[1])).not.toContain('alice');

            const uppercaseTargetType = await byIpAndTarget()(
                jsonContext({ target: 'Alice@Example.COM', targetType: 'EMAIL' }),
            );
            expect(uppercaseTargetType[1]).toBe(`tgt:email-h1:${expectedHmac}`);
            expect(String(uppercaseTargetType[1])).not.toContain('@');
        });
    });
});
