/**
 * Password Reset Tokens Repository
 *
 * Data access for the password reset flow. Extends BaseRepository for
 * transaction-context detection and read/write splitting.
 *
 * `consume` and `complete` update conditionally and return the row only if THIS
 * call was the one that moved it. Two concurrent confirms — or two concurrent
 * password submits — therefore produce one winner and one refusal, rather than
 * both proceeding on a row they each read as unclaimed. Read-then-write would
 * lose that race.
 *
 * The `findLive*` lookups filter to usable rows rather than returning anything
 * they find. Every refusal on this flow is the same 401 whatever caused it, so
 * there is nothing for a caller to learn from the difference — and a filter in
 * the query cannot be forgotten by a caller the way a state check can.
 */

import { passwordResetTokens } from '../entities/password-reset-tokens';
import type { NewPasswordResetToken, PasswordResetToken } from '../entities/password-reset-tokens';
import { eq, and, gt, isNull, sql } from 'drizzle-orm';
import { AccountStateRepository, type AccountWrites } from './account-state.repository';

/** The reset row a spending statement names, and the account whose lock it runs under. */
type TokenHandle = Pick<PasswordResetToken, 'id' | 'userId'>;

export class PasswordResetTokensRepository extends AccountStateRepository
{
    static override readonly accountWrites: AccountWrites<PasswordResetTokensRepository> = {
        create: { account: data => data.userId },
        createPending: { account: data => data.userId },
        issue: { exempt: 'mints the hash onto the pending row its request wrote, conditional on that row still live (not superseded, consumed or completed); it holds no other row and opens nothing — `consume` and `complete` are what spend it, under the lock' },
        backfillTokenizedEmail: { account: (_id, userId) => userId },
        deleteAllByUserId: { account: userId => userId },
        consume: { account: token => token.userId },
        complete: { account: token => token.userId },
        supersedeAllLiveByUserId: { account: userId => userId },
    };

    /**
     * Create a reset link row.
     * Write primary.
     */
    async create(data: NewPasswordResetToken): Promise<PasswordResetToken>
    {
        const result = await this.db
            .insert(passwordResetTokens)
            .values(data)
            .returning();

        return result[0];
    }

    /**
     * Create a reset link row that has no token yet.
     *
     * The link is minted by the `auth.link-mail` job, not by the request, so the
     * row starts without a hash and `issue` writes one. Both delivery modes take
     * this path, which is what keeps "a hash lands only through `issue`" true.
     *
     * Write primary.
     */
    async createPending(data: {
        userId: number;
        email: string;
        returnPath: string | null;
        expiresAt: Date;
    }): Promise<PasswordResetToken>
    {
        const result = await this.db
            .insert(passwordResetTokens)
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
    async issue(id: number, tokenHash: string): Promise<PasswordResetToken | null>
    {
        const result = await this.db
            .update(passwordResetTokens)
            .set({ tokenHash })
            .where(
                and(
                    eq(passwordResetTokens.id, id),
                    isNull(passwordResetTokens.consumedAt),
                    isNull(passwordResetTokens.supersededAt),
                    isNull(passwordResetTokens.completedAt),
                    gt(passwordResetTokens.expiresAt, new Date()),
                ),
            )
            .returning();

        return result[0] ?? null;
    }

    /**
     * Find a link that can still be exchanged for a setup session: unconsumed,
     * not superseded, not completed, not expired.
     *
     * Read replica.
     */
    async findLiveByTokenHash(tokenHash: string): Promise<PasswordResetToken | null>
    {
        const result = await this.readDb
            .select()
            .from(passwordResetTokens)
            .where(
                and(
                    eq(passwordResetTokens.tokenHash, tokenHash),
                    isNull(passwordResetTokens.consumedAt),
                    isNull(passwordResetTokens.supersededAt),
                    isNull(passwordResetTokens.completedAt),
                    gt(passwordResetTokens.expiresAt, new Date()),
                ),
            )
            .limit(1);

        return result[0] ?? null;
    }

    /**
     * Find a setup session that can still be used to set a password.
     *
     * Write primary: read before the completion's transaction opens, moments
     * after the session was opened, which a replica may not have yet.
     */
    async findLiveSetupBySecretHash(setupSecretHash: string): Promise<PasswordResetToken | null>
    {
        const result = await this.db
            .select()
            .from(passwordResetTokens)
            .where(
                and(
                    eq(passwordResetTokens.setupSecretHash, setupSecretHash),
                    isNull(passwordResetTokens.supersededAt),
                    isNull(passwordResetTokens.completedAt),
                    gt(passwordResetTokens.setupExpiresAt, new Date()),
                ),
            )
            .limit(1);

        return result[0] ?? null;
    }

    /**
     * Consume a link and open a setup session on it, but only if it is still
     * unconsumed and not superseded.
     *
     * @returns the updated row, or null if another request claimed it first
     */
    async consume(
        token: TokenHandle,
        setupSecretHash: string,
        setupExpiresAt: Date,
    ): Promise<PasswordResetToken | null>
    {
        const result = await this.db
            .update(passwordResetTokens)
            .set({
                consumedAt: new Date(),
                setupSecretHash,
                setupExpiresAt,
            })
            .where(
                and(
                    eq(passwordResetTokens.id, token.id),
                    eq(passwordResetTokens.userId, token.userId),
                    isNull(passwordResetTokens.consumedAt),
                    isNull(passwordResetTokens.supersededAt),
                ),
            )
            .returning();

        return result[0] ?? null;
    }

    /**
     * Mark a setup session as completed, but only if it has not completed
     * already, nor been superseded, nor expired: the session was found live
     * before the app's password rule was asked, and this is the check that
     * still holds after it.
     *
     * @returns the updated row, or null if another request completed it first
     */
    async complete(token: TokenHandle): Promise<PasswordResetToken | null>
    {
        const now = new Date();
        const result = await this.db
            .update(passwordResetTokens)
            .set({ completedAt: now })
            .where(
                and(
                    eq(passwordResetTokens.id, token.id),
                    eq(passwordResetTokens.userId, token.userId),
                    isNull(passwordResetTokens.completedAt),
                    isNull(passwordResetTokens.supersededAt),
                    gt(passwordResetTokens.setupExpiresAt, now),
                ),
            )
            .returning();

        return result[0] ?? null;
    }

    /**
     * Supersede every live link for an account, so requesting a new one
     * invalidates the previous one and any setup session opened from it.
     *
     * Write primary.
     *
     * @returns number of rows superseded
     */
    async supersedeAllLiveByUserId(userId: number): Promise<number>
    {
        const result = await this.db
            .update(passwordResetTokens)
            .set({ supersededAt: new Date() })
            .where(
                and(
                    eq(passwordResetTokens.userId, userId),
                    isNull(passwordResetTokens.supersededAt),
                    isNull(passwordResetTokens.completedAt),
                ),
            )
            .returning();

        return result.length;
    }

    /**
     * Delete all password reset rows belonging to `userId` (account anonymization / purge cleanup).
     */
    async deleteAllByUserId(userId: number): Promise<number>
    {
        const deleted = await this.db
            .delete(passwordResetTokens)
            .where(eq(passwordResetTokens.userId, userId))
            .returning({ id: passwordResetTokens.id });

        return deleted.length;
    }

    /**
     * Stage 2 backfill helper: read a bounded batch of rows whose `email` is not yet tokenized.
     */
    async findPlaintextEmailBatch(
        batchSize: number,
        afterId: number = 0,
    ): Promise<Array<{ id: number; userId: number; email: string }>>
    {
        return await this.db
            .select({
                id: passwordResetTokens.id,
                userId: passwordResetTokens.userId,
                email: passwordResetTokens.email,
            })
            .from(passwordResetTokens)
            .where(sql`${passwordResetTokens.id} > ${afterId} AND ${passwordResetTokens.email} !~ '^val_e_[0-9a-hjkmnp-tv-z]{26}$'`)
            .orderBy(passwordResetTokens.id)
            .limit(batchSize);
    }

    /**
     * Stage 2 backfill helper: write tokenized `email` conditionally under `userId`'s account lock.
     */
    async backfillTokenizedEmail(id: number, userId: number, expectedEmail: string, emailToken: string): Promise<boolean>
    {
        const updated = await this.db
            .update(passwordResetTokens)
            .set({ email: emailToken })
            .where(and(
                eq(passwordResetTokens.id, id),
                eq(passwordResetTokens.userId, userId),
                eq(passwordResetTokens.email, expectedEmail),
            ))
            .returning({ id: passwordResetTokens.id });

        return updated.length > 0;
    }

    /**
     * Stage 3 verifier helper: count non-token `email` rows.
     */
    async countPlaintextEmails(): Promise<number>
    {
        const [row] = await this.db
            .select({
                count: sql<number>`count(*) filter (where ${passwordResetTokens.email} !~ '^val_e_[0-9a-hjkmnp-tv-z]{26}$')`,
            })
            .from(passwordResetTokens);

        return Number(row?.count ?? 0);
    }
}

// Default instance export
export const passwordResetTokensRepository = new PasswordResetTokensRepository();
