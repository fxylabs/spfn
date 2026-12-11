/**
 * MFA Challenges Repository
 *
 * Data access for the row that stands between a registered-but-inactive key and
 * a session. Extends BaseRepository for transaction-context detection and
 * read/write splitting.
 *
 * Every lookup here is by `challenge_hash` and never by id. The secret is what
 * the caller holds; the hash is what this table has, so a row can only be found
 * by someone who already had the secret — a guess reaches no row at all.
 * Wrong proofs are not counted on the row: they spend the account's one
 * budget (`mfa-attempt-budgets.repository.ts`), which a new sign-in does not
 * refill.
 */

import { and, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';

import { mfaChallenges } from '../entities/mfa-challenges';
import type { MfaChallenge, NewMfaChallenge } from '../entities/mfa-challenges';
import { userPublicKeys } from '../entities/user-public-keys';
import { AccountStateRepository, type AccountWrites } from './account-state.repository';

export class MfaChallengesRepository extends AccountStateRepository
{
    static override readonly accountWrites: AccountWrites<MfaChallengesRepository> = {
        create: { account: data => data.userId },
        markVerified: { account: challenge => challenge.userId },
        markKeyPending: { account: challenge => challenge.userId },
        resecret: { account: challenge => challenge.userId },
        activateKey: { account: challenge => challenge.userId },
        sweepFinishedOf: { account: userId => userId },
        deleteAllByUserId: { account: userId => userId },
        backfillLoginEventEmail: { account: (_id, userId) => userId },
    };

    /** Park a fresh challenge. The caller has already written the pending key. */
    async create(data: NewMfaChallenge): Promise<MfaChallenge>
    {
        return await this._create(mfaChallenges, data);
    }

    /**
     * The challenge this secret names, whatever state it is in.
     *
     * Reads the primary rather than the replica: `verify` decides whether a key
     * becomes usable, and a replica lagging behind the 202 that created the row
     * would refuse a challenge the caller was handed a moment ago.
     */
    async findByHash(challengeHash: string): Promise<MfaChallenge | null>
    {
        const result = await this.db
            .select()
            .from(mfaChallenges)
            .where(eq(mfaChallenges.challengeHash, challengeHash))
            .limit(1);

        return result[0] ?? null;
    }

    /**
     * The live challenge already outstanding for this key, if there is one.
     *
     * What makes a retried registration resume rather than collide: a native
     * client reusing its keyId, or an OAuth state replayed from the back button,
     * gets the challenge it was already given instead of a 409 about a key it
     * does own.
     */
    async findLiveByKeyId(userId: number, keyId: string): Promise<MfaChallenge | null>
    {
        const result = await this.db
            .select()
            .from(mfaChallenges)
            .where(and(
                eq(mfaChallenges.userId, userId),
                eq(mfaChallenges.keyId, keyId),
                isNull(mfaChallenges.verifiedAt),
                gt(mfaChallenges.expiresAt, new Date()),
            ))
            .limit(1);

        return result[0] ?? null;
    }

    /**
     * Spend the challenge, or answer false because somebody else already did.
     *
     * A conditional UPDATE and not a read followed by a write: two verifies
     * arriving together would both pass a read, and a challenge is single use.
     * Every condition the caller checked is restated here, so the row that is
     * marked is a row that was still spendable at the moment it was marked.
     */
    async markVerified(challenge: MfaChallenge): Promise<boolean>
    {
        const result = await this.db
            .update(mfaChallenges)
            .set({ verifiedAt: new Date() })
            .where(and(
                eq(mfaChallenges.id, challenge.id),
                eq(mfaChallenges.keyEpoch, challenge.keyEpoch),
                isNull(mfaChallenges.verifiedAt),
                gt(mfaChallenges.expiresAt, new Date()),
            ))
            .returning();

        return result.length > 0;
    }

    /**
     * Point an inactive key at the challenge that gates it.
     *
     * A second statement rather than a column on the insert, because the
     * challenge references the key: the key row has to exist before the
     * challenge can, so the back-reference is written once both do. Both run
     * inside the registering route's transaction.
     */
    async markKeyPending(challenge: MfaChallenge): Promise<void>
    {
        await this.db
            .update(userPublicKeys)
            .set({ pendingMfaChallengeId: challenge.id })
            .where(and(eq(userPublicKeys.keyId, challenge.keyId), eq(userPublicKeys.userId, challenge.userId)));
    }

    /**
     * Give a live challenge a fresh secret, leaving everything else alone.
     *
     * What a retried registration gets. The row keeps its id and its expiry, so
     * retrying is not a way to buy another ten minutes; only the secret is new, because the old one was never
     * stored and cannot be handed out twice.
     */
    async resecret(challenge: MfaChallenge, challengeHash: string): Promise<boolean>
    {
        const result = await this.db
            .update(mfaChallenges)
            .set({ challengeHash })
            .where(and(
                eq(mfaChallenges.id, challenge.id),
                eq(mfaChallenges.userId, challenge.userId),
                isNull(mfaChallenges.verifiedAt),
                gt(mfaChallenges.expiresAt, new Date()),
            ))
            .returning({ id: mfaChallenges.id });

        return result.length > 0;
    }

    /**
     * Mark a key active and no longer pending — what a verified challenge buys.
     *
     * Conditioned on the challenge id, so this can only activate the key that
     * challenge was minted for.
     */
    async activateKey(challenge: MfaChallenge): Promise<void>
    {
        await this.db
            .update(userPublicKeys)
            .set({ isActive: true, pendingMfaChallengeId: null })
            .where(and(
                eq(userPublicKeys.keyId, challenge.keyId),
                eq(userPublicKeys.userId, challenge.userId),
                eq(userPublicKeys.pendingMfaChallengeId, challenge.id),
            ));
    }

    /**
     * Up to `limit` accounts holding a challenge nobody can finish any more —
     * expired by the cutoff, or spent. Read on the primary: what it names is
     * deleted next. The rest wait for the next sweep run.
     */
    async findAccountsWithFinished(cutoff: Date, limit: number): Promise<number[]>
    {
        const rows = await this.db
            .selectDistinct({ userId: mfaChallenges.userId })
            .from(mfaChallenges)
            .where(finishedBy(cutoff))
            .orderBy(mfaChallenges.userId)
            .limit(limit);

        return rows.map(row => row.userId);
    }

    /**
     * Clear out one account's challenges nobody finished, and the keys they
     * were gating. Its caller holds that account's lock: the keys and the
     * challenges are the rows `mfa/verify` writes under it.
     *
     * Counted from the read rather than from either delete, because the two
     * overlap: deleting a pending key cascades onto its challenge, so the second
     * statement finds only the challenges whose key had already gone some other
     * way — and a count taken there would report a sweep that did nothing.
     *
     * A spent challenge is kept for the same span as an expired one, so a replay
     * inside the window meets "already verified" from a row rather than
     * "unknown" from an absence. The 401 is the same either way; the record is
     * not.
     *
     * @returns how many challenge rows are gone
     */
    async sweepFinishedOf(userId: number, cutoff: Date): Promise<number>
    {
        const finished = and(eq(mfaChallenges.userId, userId), finishedBy(cutoff));
        const doomed = await this.db
            .select({ id: mfaChallenges.id })
            .from(mfaChallenges)
            .where(finished);

        if (doomed.length === 0)
        {
            return 0;
        }

        await this.db
            .delete(userPublicKeys)
            .where(and(
                eq(userPublicKeys.userId, userId),
                inArray(userPublicKeys.pendingMfaChallengeId, doomed.map(row => row.id)),
            ));

        await this.db.delete(mfaChallenges).where(finished);

        return doomed.length;
    }

    /**
     * Stage 2 backfill helper: read a bounded batch of rows whose `login_event->>'email'` is non-null and not yet tokenized.
     */
    async findPlaintextLoginEventBatch(
        batchSize: number,
        afterId: number = 0,
    ): Promise<Array<{ id: number; userId: number; email: string }>>
    {
        return await this.db
            .select({
                id: mfaChallenges.id,
                userId: mfaChallenges.userId,
                email: sql<string>`${mfaChallenges.loginEvent}->>'email'`,
            })
            .from(mfaChallenges)
            .where(sql`${mfaChallenges.id} > ${afterId} AND ${mfaChallenges.loginEvent} IS NOT NULL AND (${mfaChallenges.loginEvent}->>'email') IS NOT NULL AND (${mfaChallenges.loginEvent}->>'email') !~ '^val_e_[0-9a-hjkmnp-tv-z]{26}$'`)
            .orderBy(mfaChallenges.id)
            .limit(batchSize);
    }

    /**
     * Delete all MFA challenge rows belonging to `userId` under the account lock.
     */
    async deleteAllByUserId(userId: number): Promise<number>
    {
        const deleted = await this.db
            .delete(mfaChallenges)
            .where(eq(mfaChallenges.userId, userId))
            .returning({ id: mfaChallenges.id });

        return deleted.length;
    }

    /**
     * Stage 2 backfill helper: replace `login_event.email` with `emailToken` conditionally under `userId`'s account lock.
     */
    async backfillLoginEventEmail(id: number, userId: number, expectedEmail: string, emailToken: string): Promise<boolean>
    {
        const updated = await this.db
            .update(mfaChallenges)
            .set({
                loginEvent: sql`jsonb_set(${mfaChallenges.loginEvent}, '{email}', to_jsonb(${emailToken}::text), false)`,
            })
            .where(and(
                eq(mfaChallenges.id, id),
                eq(mfaChallenges.userId, userId),
                sql`${mfaChallenges.loginEvent} IS NOT NULL AND (${mfaChallenges.loginEvent}->>'email') = ${expectedEmail}`,
            ))
            .returning({ id: mfaChallenges.id });

        return updated.length > 0;
    }

    /**
     * Stage 3 verifier helper: count rows where `login_event->>'email'` is non-null and not an `IdentityPiiPort` token.
     */
    async countPlaintextLoginEventEmails(): Promise<number>
    {
        const [row] = await this.db
            .select({
                count: sql<number>`count(*) filter (where ${mfaChallenges.loginEvent} is not null and (${mfaChallenges.loginEvent}->>'email') is not null and (${mfaChallenges.loginEvent}->>'email') !~ '^val_e_[0-9a-hjkmnp-tv-z]{26}$')`,
            })
            .from(mfaChallenges);

        return Number(row?.count ?? 0);
    }
}

/** A challenge expired by the cutoff, or already spent. */
function finishedBy(cutoff: Date)
{
    return or(lte(mfaChallenges.expiresAt, cutoff), isNotNull(mfaChallenges.verifiedAt));
}

// Default instance export
export const mfaChallengesRepository = new MfaChallengesRepository();
