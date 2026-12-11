/**
 * Account-Exists Notices Repository
 *
 * The dedupe window of the "account already exists" notice, one row per
 * folded address. See the entity for why it is not a verification code.
 */

import { BaseRepository, runInTransaction } from '@spfn/core/db';
import { eq, lte, sql } from 'drizzle-orm';
import { accountExistsNotices } from '../entities/account-exists-notices';

export class AccountExistsNoticesRepository extends BaseRepository
{
    /**
     * Open a new notice window for `target` unless one is still running.
     *
     * One statement, so two signups racing on the same address cannot both
     * win: the insert takes an address never noticed, the conditional update
     * one whose window ended, and either way the row is returned only to the
     * caller that moved it.
     *
     * @returns Whether this caller opened the window and so sends the notice
     */
    async claimWindow(target: string, windowMs: number): Promise<boolean>
    {
        const now = new Date();
        const claimed = await this.db
            .insert(accountExistsNotices)
            .values({ target, sentAt: now })
            .onConflictDoUpdate({
                target: accountExistsNotices.target,
                set: { sentAt: now },
                setWhere: lte(accountExistsNotices.sentAt, new Date(now.getTime() - windowMs)),
            })
            .returning({ target: accountExistsNotices.target });

        return claimed.length > 0;
    }

    /** Forget an address — what purging the account it belongs to means. */
    async deleteByTarget(target: string): Promise<void>
    {
        await this.db.delete(accountExistsNotices).where(eq(accountExistsNotices.target, target));
    }

    /**
     * Stage 2 backfill helper: read a bounded batch of email notice rows still holding `@` in `target`.
     */
    async findPlaintextEmailBatch(batchSize: number): Promise<Array<{ target: string; sentAt: Date }>>
    {
        return await this.db
            .select()
            .from(accountExistsNotices)
            .where(sql`${accountExistsNotices.target} LIKE '%@%'`)
            .orderBy(accountExistsNotices.target)
            .limit(batchSize);
    }

    /**
     * Stage 2 backfill helper: convert a plaintext email `target` row into `digestTarget` (`ed1:<hex>`),
     * merging `GREATEST(sent_at)` on collision and deleting the plaintext row atomically.
     */
    async migratePlaintextToDigestTarget(plaintextTarget: string, digestTarget: string, sentAt: Date): Promise<boolean>
    {
        return await runInTransaction(async () =>
        {
            const deleted = await this.db
                .delete(accountExistsNotices)
                .where(eq(accountExistsNotices.target, plaintextTarget))
                .returning({ sentAt: accountExistsNotices.sentAt });

            if (deleted.length === 0)
            {
                return false;
            }

            const effectiveSentAt = deleted[0]!.sentAt > sentAt ? deleted[0]!.sentAt : sentAt;

            await this.db
                .insert(accountExistsNotices)
                .values({ target: digestTarget, sentAt: effectiveSentAt })
                .onConflictDoUpdate({
                    target: accountExistsNotices.target,
                    set: { sentAt: sql`GREATEST(${accountExistsNotices.sentAt}, excluded.sent_at)` },
                });

            return true;
        }, { context: 'auth:account-exists-notice-backfill' });
    }

    /**
     * Stage 3 verifier helper: count rows whose `target` contains `@` (plaintext email).
     */
    async countPlaintextEmailTargets(): Promise<number>
    {
        const [row] = await this.db
            .select({
                count: sql<number>`count(*) filter (where ${accountExistsNotices.target} like '%@%')`,
            })
            .from(accountExistsNotices);

        return Number(row?.count ?? 0);
    }
}

export const accountExistsNoticesRepository = new AccountExistsNoticesRepository();
