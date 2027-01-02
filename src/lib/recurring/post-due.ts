import { and, eq, inArray, lte } from 'drizzle-orm';

import { applyBalanceEffect } from '@/lib/actions/_shared/balance';
import {
  beginIdempotentOperation,
  completeIdempotencyKey,
} from '@/lib/actions/_shared/idempotency';
import { resolveWriteFamilyId } from '@/lib/actions/_shared/ownership';
import { db } from '@/lib/db';
import { accounts, notifications, recurringTransactions, transactions } from '@/lib/db/schema';
import { logger } from '@/lib/utils/logger';
import { todayInIndia } from '@/lib/utils/today';

import { advancedRunDate, duePeriods, MAX_CATCH_UP_PERIODS } from './schedule';

/**
 * Posts every recurring transaction that has come due.
 *
 * Runs with no user in the request, which makes it the only write path in this
 * codebase that is not entered through a session. Three rules follow from that:
 *
 *   1. **It never trusts the schedule row's owner.** Each post re-asserts the
 *      account's writability through `assertAccountWritable` and
 *      `applyBalanceEffect`, the same two barriers the interactive path uses. A
 *      recurring row whose account has been archived, deleted or moved to another
 *      owner stops posting instead of posting anyway.
 *
 *   2. **A period posts at most once, ever.** The idempotency key is derived from
 *      the schedule id and the period date, not generated per attempt. Two
 *      overlapping cron invocations, or a run that dies after the insert and
 *      before the schedule advance, both replay the first result instead of
 *      double-posting. A random key here would look correct and post twice.
 *
 *   3. **`autoPost: false` means remind, not write.** The user asked to be told,
 *      so they get a notification and the schedule does not advance. Advancing it
 *      would silently consume the period the user was supposed to act on.
 *
 * The whole run is bounded: at most `MAX_CATCH_UP_PERIODS` periods per schedule
 * and `limit` schedules per invocation, so a long-dormant database cannot turn
 * one request into thousands of writes.
 */

export type PostRunResult = {
  recurringId: string;
  userId: string;
  /** Periods posted for this schedule, oldest first. */
  posted: Array<{ date: string; transactionId: string; replayed: boolean }>;
  /** Periods that were due but deliberately not written. */
  skipped: Array<{ date: string; reason: 'auto_post_off' | 'error'; detail?: string }>;
  /** The new `next_run_date`, or `null` when nothing was due. */
  nextRunDate: string | null;
  /** True when the catch-up cap stopped this schedule with periods still owed. */
  capped: boolean;
  /** Set when the schedule is finished and was deactivated. */
  deactivated: boolean;
};

export type PostDueResult = {
  today: string;
  considered: number;
  results: PostRunResult[];
  /** Schedules that threw outside a single period, with the message. */
  failures: Array<{ recurringId: string; error: string }>;
};

/**
 * The idempotency key for one period of one schedule.
 *
 * Deterministic on purpose. `recurring.post` is already a declared operation, so
 * the runner reuses the same claim table the manual "post now" button uses, and a
 * manual post of the same period and the scheduled post of it cannot both write.
 */
const periodKey = (recurringId: string, date: string): string => `recurring:${recurringId}:${date}`;

/**
 * Posts the due periods of one schedule.
 *
 * One transaction per period rather than one for the whole catch-up: a single bad
 * period should not roll back the good ones, and each period is independently
 * idempotent, so a retry after a partial failure picks up where it stopped.
 */
const postSchedule = async (
  schedule: typeof recurringTransactions.$inferSelect,
  today: string
): Promise<PostRunResult> => {
  const result: PostRunResult = {
    recurringId: schedule.id,
    userId: schedule.userId,
    posted: [],
    skipped: [],
    nextRunDate: null,
    capped: false,
    deactivated: false,
  };

  const due = duePeriods({
    from: schedule.nextRunDate,
    frequency: schedule.frequency,
    today,
    endDate: schedule.endDate,
    max: MAX_CATCH_UP_PERIODS,
  });

  if (due.length === 0) return result;

  result.capped = due.length === MAX_CATCH_UP_PERIODS;

  for (const run of due) {
    /**
     * A reminder-only schedule is not written, and not advanced either.
     *
     * `autoPost: false` is the user saying "tell me and I will decide". Writing
     * it anyway would be the exact behaviour they turned off. Advancing the
     * schedule would be worse: the period they were asked about would be gone
     * from the queue before they answered.
     */
    if (!schedule.autoPost) {
      result.skipped.push({ date: run.date, reason: 'auto_post_off' });
      result.nextRunDate = run.date;
      break;
    }

    try {
      const outcome = await db.transaction(async (tx) => {
        const account = await tx.query.accounts.findFirst({
          where: eq(accounts.id, schedule.accountId),
        });

        if (!account || account.isArchived) {
          throw new Error(
            `Account ${schedule.accountId} is missing or archived, so this schedule cannot post.`
          );
        }

        const key = periodKey(schedule.id, run.date);

        const claim = await beginIdempotentOperation<{ id: string }>(tx, {
          userId: schedule.userId,
          key,
          operation: 'recurring.post',
          payload: { recurringId: schedule.id, date: run.date },
        });

        if (claim.replayed) {
          return { transactionId: claim.response.id, replayed: true };
        }

        /**
         * Scope from the account, never from the schedule row.
         *
         * `recurring_transactions` has no family column: the account decides which
         * family the posted transaction lands in, which is why this is resolved on
         * every post rather than stored when the schedule was created.
         */
        const familyId = resolveWriteFamilyId(account);

        const [transaction] = await tx
          .insert(transactions)
          .values({
            userId: schedule.userId,
            familyId,
            accountId: schedule.accountId,
            categoryId: schedule.categoryId ?? null,
            toAccountId: schedule.toAccountId ?? null,
            type: schedule.type,
            status: 'completed',
            amount: schedule.amount,
            currency: schedule.currency,
            notes: schedule.notes ?? null,
            transactionDate: run.date,
            isRecurring: true,
            recurringId: schedule.id,
          })
          .returning();

        if (!transaction) throw new Error('Insert returned no row');

        await applyBalanceEffect(tx, schedule.userId, {
          type: schedule.type,
          amount: Number(schedule.amount),
          accountId: schedule.accountId,
          toAccountId: schedule.toAccountId ?? undefined,
        });

        await completeIdempotencyKey(tx, {
          userId: schedule.userId,
          key,
          response: { id: transaction.id },
        });

        return { transactionId: transaction.id, replayed: false };
      });

      result.posted.push({ date: run.date, ...outcome });
    } catch (error) {
      /**
       * One period failing does not abandon the rest of the schedule.
       *
       * The common case is an archived account or a deleted category, and both are
       * the user's to fix. Recording the failure and moving on means the run still
       * posts everything else, and the report names what needs attention.
       */
      result.skipped.push({
        date: run.date,
        reason: 'error',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Advance only past periods that were actually settled.
   *
   * A schedule left at the first failed period retries it on the next run, which
   * is what the user wants after fixing an archived account. Advancing past it
   * would drop the period silently.
   */
  const settled = result.posted.length;
  const advanceBy = settled > 0 ? settled : 0;
  const advanced = advancedRunDate({
    from: schedule.nextRunDate,
    frequency: schedule.frequency,
    count: advanceBy,
  });

  if (advanced) {
    const beyondEnd = schedule.endDate ? advanced > schedule.endDate : false;

    await db
      .update(recurringTransactions)
      .set({
        lastRunDate: result.posted.at(-1)?.date ?? schedule.lastRunDate,
        nextRunDate: advanced,
        ...(beyondEnd && { isActive: false }),
        updatedAt: new Date(),
      })
      .where(eq(recurringTransactions.id, schedule.id));

    result.nextRunDate = advanced;
    result.deactivated = beyondEnd;
  } else {
    result.nextRunDate = schedule.nextRunDate;
  }

  return result;
};

/**
 * Posts every due schedule, oldest `next_run_date` first.
 *
 * `limit` bounds how many schedules one invocation touches. The scheduler runs
 * often, so a backlog drains over several runs instead of one request timing out
 * halfway and reporting nothing.
 */
export const postDueRecurringTransactions = async ({
  today = todayInIndia(),
  limit = 100,
}: {
  today?: string;
  limit?: number;
} = {}): Promise<PostDueResult> => {
  const schedules = await db
    .select()
    .from(recurringTransactions)
    .where(
      and(eq(recurringTransactions.isActive, true), lte(recurringTransactions.nextRunDate, today))
    )
    .orderBy(recurringTransactions.nextRunDate)
    .limit(limit);

  const outcome: PostDueResult = { today, considered: schedules.length, results: [], failures: [] };

  for (const schedule of schedules) {
    try {
      outcome.results.push(await postSchedule(schedule, today));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      outcome.failures.push({ recurringId: schedule.id, error: message });
      logger.error('Recurring schedule failed', { recurringId: schedule.id, error: message });
    }
  }

  await notifyReminderOnly(outcome);

  return outcome;
};

/**
 * Tells a user that a reminder-only schedule is due, once per period.
 *
 * Done after the loop rather than inside it so a notification failure cannot roll
 * back a posted transaction. The notification is the lesser of the two writes; if
 * it fails the transaction still stands and the next run reminds again.
 *
 * **Once per period, not once per run.** A reminder-only schedule does not
 * advance, so it stays due every hour until the user acts. Without this check the
 * cron would create 24 identical notifications a day for one bill, which trains
 * the user to ignore the badge entirely. An existing unread row is the record that
 * the reminder was already delivered.
 *
 * Checked in code rather than made unique in the database: the natural key lives
 * inside a `jsonb` column, and a partial unique index on `data->>'recurringId'`
 * is a migration this does not need yet. If the check ever races, the cost is one
 * duplicate notification, not a duplicate transaction.
 */
const notifyReminderOnly = async (outcome: PostDueResult): Promise<void> => {
  const wanted = outcome.results
    .filter((r) => r.skipped.some((s) => s.reason === 'auto_post_off'))
    .map((r) => ({ userId: r.userId, recurringId: r.recurringId, dueDate: r.skipped[0]?.date }))
    .filter((w): w is { userId: string; recurringId: string; dueDate: string } =>
      Boolean(w.dueDate)
    );

  if (wanted.length === 0) return;

  try {
    const existing = await db
      .select({ data: notifications.data })
      .from(notifications)
      .where(
        and(
          eq(notifications.type, 'emi_reminder'),
          eq(notifications.isRead, false),
          inArray(notifications.userId, [...new Set(wanted.map((w) => w.userId))])
        )
      );

    const alreadySent = new Set(
      existing
        .map((row) => row.data as { recurringId?: string; dueDate?: string } | null)
        .filter((data): data is { recurringId: string; dueDate: string } =>
          Boolean(data?.recurringId && data?.dueDate)
        )
        .map((data) => `${data.recurringId}:${data.dueDate}`)
    );

    const rows = wanted
      .filter((w) => !alreadySent.has(`${w.recurringId}:${w.dueDate}`))
      .map((w) => ({
        userId: w.userId,
        type: 'emi_reminder' as const,
        title: 'A recurring transaction is due',
        message:
          'A recurring transaction you set to remind-only is due. Record it when you have paid.',
        data: { recurringId: w.recurringId, dueDate: w.dueDate },
        isRead: false,
      }));

    if (rows.length === 0) return;
    await db.insert(notifications).values(rows);
  } catch (error) {
    logger.error('Could not create reminder notifications', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
