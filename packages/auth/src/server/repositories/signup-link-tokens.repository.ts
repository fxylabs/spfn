/**
 * Signup Link Tokens Repository
 *
 * Data access for the verified-email signup flow. Extends BaseRepository for
 * transaction-context detection and read/write splitting.
 *
 * The two claim methods (`claimLink`, `claimSetupSession`) update conditionally
 * and return the row only if THIS call was the one that moved it. Two concurrent
 * confirms — or two concurrent password submits — therefore produce one winner
 * and one refusal, rather than both proceeding on a row they each read as
 * unclaimed. Read-then-write would lose that race.
 */

import { signupLinkTokens } from '../entities/signup-link-tokens';
import type { NewSignupLinkToken, SignupLinkToken } from '../entities/signup-link-tokens';
import { normalizeEmail } from '../helpers/email';
import { getIdentityPiiConfig, isDigestTarget, isEmailPiiToken } from '../lib/identity-pii';
import { BaseRepository } from '@spfn/core/db';
import { eq, and, or, gt, isNull, sql, type SQL } from 'drizzle-orm';

export class SignupLinkTokensRepository extends BaseRepository
{
    /**
     * Create a signup link row.
     * Write primary.
     */
    async create(data: NewSignupLinkToken): Promise<SignupLinkToken>
    {
        const result = await this.db
            .insert(signupLinkTokens)
            .values(data)
            .returning();

        return result[0];
    }

    /**
     * Create a signup link row that has no token yet.
     *
     * The link is minted by the `auth.link-mail` job, not by the request, so the
     * row starts without a hash and `issue` writes one. Both delivery modes take
     * this path, which is what keeps "a hash lands only through `issue`" true.
     *
     * Write primary.
     */
    async createPending(data: {
        email: string;
        emailLookupDigest?: Buffer | null;
        emailSubjectId?: string | null;
        returnPath: string | null;
        expiresAt: Date;
    }): Promise<SignupLinkToken>
    {
        const result = await this.db
            .insert(signupLinkTokens)
            .values(data)
            .returning();

        return result[0];
    }

    /**
     * Write the token hash onto a pending row, but only if the link may still be
     * delivered: not consumed, not superseded, not completed, not expired.
     *
     * One statement rather than a read and a write, so a row superseded by a
     * newer request between the two never receives a credential — the worker
     * simply finds nothing to issue and sends no mail.
     *
     * @returns the issued row, or null if the row is no longer deliverable
     */
    async issue(id: number, tokenHash: string): Promise<SignupLinkToken | null>
    {
        const result = await this.db
            .update(signupLinkTokens)
            .set({ tokenHash })
            .where(
                and(
                    eq(signupLinkTokens.id, id),
                    isNull(signupLinkTokens.consumedAt),
                    isNull(signupLinkTokens.supersededAt),
                    isNull(signupLinkTokens.completedAt),
                    gt(signupLinkTokens.expiresAt, new Date()),
                ),
            )
            .returning();

        return result[0] ?? null;
    }

    /**
     * Find a row by the hash of an emailed token, in any state.
     *
     * Deliberately unfiltered: the caller decides why a link is refused, and a
     * row filtered out here would be indistinguishable from an unknown token in
     * the logs.
     *
     * Read replica.
     */
    async findByTokenHash(tokenHash: string): Promise<SignupLinkToken | null>
    {
        const result = await this.readDb
            .select()
            .from(signupLinkTokens)
            .where(eq(signupLinkTokens.tokenHash, tokenHash))
            .limit(1);

        return result[0] ?? null;
    }

    /**
     * Find a row by the hash of a setup session secret, in any state.
     *
     * Write primary: read before the completion's transaction opens, moments
     * after the session was opened, which a replica may not have yet.
     */
    async findBySetupSecretHash(setupSecretHash: string): Promise<SignupLinkToken | null>
    {
        const result = await this.db
            .select()
            .from(signupLinkTokens)
            .where(eq(signupLinkTokens.setupSecretHash, setupSecretHash))
            .limit(1);

        return result[0] ?? null;
    }

    /**
     * Consume a link and open a setup session on it, but only if it is still
     * unconsumed and not superseded.
     *
     * @returns the updated row, or null if another request claimed it first
     */
    async claimLink(
        id: number,
        setupSecretHash: string,
        setupExpiresAt: Date,
    ): Promise<SignupLinkToken | null>
    {
        const result = await this.db
            .update(signupLinkTokens)
            .set({
                consumedAt: new Date(),
                setupSecretHash,
                setupExpiresAt,
            })
            .where(
                and(
                    eq(signupLinkTokens.id, id),
                    isNull(signupLinkTokens.consumedAt),
                    isNull(signupLinkTokens.supersededAt),
                ),
            )
            .returning();

        return result[0] ?? null;
    }

    /**
     * Mark a setup session as completed, but only if it has not completed
     * already, nor been superseded, nor expired: the session was found usable
     * before the app's password rule was asked, and this is the check that
     * still holds after it.
     *
     * @returns the updated row, or null if another request completed it first
     */
    async claimSetupSession(id: number): Promise<SignupLinkToken | null>
    {
        const now = new Date();
        const result = await this.db
            .update(signupLinkTokens)
            .set({ completedAt: now })
            .where(
                and(
                    eq(signupLinkTokens.id, id),
                    isNull(signupLinkTokens.completedAt),
                    isNull(signupLinkTokens.supersededAt),
                    gt(signupLinkTokens.setupExpiresAt, now),
                ),
            )
            .returning();

        return result[0] ?? null;
    }

    /**
     * Supersede every live link for an address, so requesting a new one
     * invalidates the previous one and any setup session opened from it.
     *
     * Write primary.
     *
     * @returns number of rows superseded
     */
    async supersedeLiveForEmail(email: string, lookupDigest?: Buffer | null): Promise<number>
    {
        const piiConfig = getIdentityPiiConfig();
        const normalized = normalizeEmail(email);
        const emailWhere: SQL = !piiConfig || lookupDigest === undefined
            ? eq(signupLinkTokens.email, email)
            : (isEmailPiiToken(email) || isEmailPiiToken(normalized) || isDigestTarget(email) || isDigestTarget(normalized))
                ? sql`false`
                : piiConfig.strictTokenOnly
                    ? (lookupDigest ? eq(signupLinkTokens.emailLookupDigest, lookupDigest) : sql`false`)
                    : (lookupDigest
                        ? or(
                            eq(signupLinkTokens.emailLookupDigest, lookupDigest),
                            and(isNull(signupLinkTokens.emailLookupDigest), sql`lower(btrim(${signupLinkTokens.email})) = ${normalized}`),
                        )!
                        : and(isNull(signupLinkTokens.emailLookupDigest), sql`lower(btrim(${signupLinkTokens.email})) = ${normalized}`)!);

        const result = await this.db
            .update(signupLinkTokens)
            .set({ supersededAt: new Date() })
            .where(
                and(
                    emailWhere,
                    isNull(signupLinkTokens.supersededAt),
                    isNull(signupLinkTokens.completedAt),
                ),
            )
            .returning();

        return result.length;
    }

    /**
     * Delete every signup link row for an address (account destruction).
     *
     * Rows key on the email text and carry no user FK, so destruction has to
     * clean them up by address the way verification codes are cleaned up.
     *
     * Write primary.
     */
    async deleteByEmail(email: string): Promise<number>
    {
        const result = await this.db
            .delete(signupLinkTokens)
            .where(eq(signupLinkTokens.email, email))
            .returning();

        return result.length;
    }

    /**
     * Delete signup link rows matching `lookupDigest` and/or `email`, returning
     * distinct non-null `emailSubjectId`s so ephemeral custody subjects can be destroyed.
     */
    async deleteByLookupDigestAndEmail(lookupDigest: Buffer | null, email: string | null): Promise<string[]>
    {
        const clauses: SQL[] = [];
        if (lookupDigest)
        {
            clauses.push(eq(signupLinkTokens.emailLookupDigest, lookupDigest));
        }
        if (email)
        {
            clauses.push(eq(signupLinkTokens.email, email));
        }
        if (clauses.length === 0)
        {
            return [];
        }

        const deleted = await this.db
            .delete(signupLinkTokens)
            .where(clauses.length === 1 ? clauses[0]! : or(...clauses)!)
            .returning({ emailSubjectId: signupLinkTokens.emailSubjectId });

        return [...new Set(deleted.map(row => row.emailSubjectId).filter((id): id is string => typeof id === 'string' && id.length > 0))];
    }

    /**
     * Stage 2 backfill helper: read a bounded batch of rows whose `email` is not yet tokenized/digested.
     */
    async findPlaintextEmailBatch(
        batchSize: number,
        afterId: number = 0,
    ): Promise<Array<{ id: number; email: string; expiresAt: Date; setupExpiresAt: Date | null; emailSubjectId: string | null }>>
    {
        return await this.db
            .select({
                id: signupLinkTokens.id,
                email: signupLinkTokens.email,
                expiresAt: signupLinkTokens.expiresAt,
                setupExpiresAt: signupLinkTokens.setupExpiresAt,
                emailSubjectId: signupLinkTokens.emailSubjectId,
            })
            .from(signupLinkTokens)
            .where(sql`${signupLinkTokens.id} > ${afterId} AND (${signupLinkTokens.email} !~ '^val_e_[0-9a-hjkmnp-tv-z]{26}$' OR ${signupLinkTokens.emailLookupDigest} IS NULL)`)
            .orderBy(signupLinkTokens.id)
            .limit(batchSize);
    }

    /**
     * Stage 2 backfill helper: lock one signup_link_tokens row (`FOR NO KEY UPDATE`) inside a transaction
     * so `protectAccountEmail` and `backfillTokenizedEmail` run atomically without orphan subjects.
     */
    async lockRowForBackfill(
        id: number,
    ): Promise<{ id: number; email: string; emailLookupDigest: Buffer | null; expiresAt: Date; setupExpiresAt: Date | null; emailSubjectId: string | null } | null>
    {
        const [row] = await this.db
            .select({
                id: signupLinkTokens.id,
                email: signupLinkTokens.email,
                emailLookupDigest: signupLinkTokens.emailLookupDigest,
                expiresAt: signupLinkTokens.expiresAt,
                setupExpiresAt: signupLinkTokens.setupExpiresAt,
                emailSubjectId: signupLinkTokens.emailSubjectId,
            })
            .from(signupLinkTokens)
            .where(eq(signupLinkTokens.id, id))
            .for('no key update');

        return row ?? null;
    }

    /**
     * Stage 2 backfill helper: write tokenized `email` conditionally where it still equals `expectedEmail`.
     */
    async backfillTokenizedEmail(
        id: number,
        expectedEmail: string,
        emailToken: string,
        emailLookupDigest: Buffer,
        emailSubjectId: string,
    ): Promise<boolean>
    {
        const updated = await this.db
            .update(signupLinkTokens)
            .set({
                email: emailToken,
                emailLookupDigest,
                emailSubjectId,
            })
            .where(and(eq(signupLinkTokens.id, id), eq(signupLinkTokens.email, expectedEmail)))
            .returning({ id: signupLinkTokens.id });

        return updated.length > 0;
    }

    /**
     * Stage 3 verifier helper: count non-token `email` rows and missing lookup digests.
     */
    async countIdentityPiiEmailViolations(): Promise<{ plaintext: number; missingDigests: number }>
    {
        const [row] = await this.db
            .select({
                plaintext: sql<number>`count(*) filter (where ${signupLinkTokens.email} !~ '^val_e_[0-9a-hjkmnp-tv-z]{26}$')`,
                missingDigests: sql<number>`count(*) filter (where ${signupLinkTokens.emailLookupDigest} is null)`,
            })
            .from(signupLinkTokens);

        return {
            plaintext: Number(row?.plaintext ?? 0),
            missingDigests: Number(row?.missingDigests ?? 0),
        };
    }
}

// Default instance export
export const signupLinkTokensRepository = new SignupLinkTokensRepository();
