import { and, eq, gte, inArray, isNotNull, lte, sql } from 'drizzle-orm';

import { db } from '@/lib/db';
import { accounts, budgets, loans, notifications, profiles } from '@/lib/db/schema';
import { logger } from '@/lib/utils/logger';
import { todayInIndia } from '@/lib/utils/today';

import { budgetProgress } from '../api/reports';

import type { BudgetProgress } from '@/types';

/**
 * Inserts producer rows, letting the unique index settle a race and surviving a
 * deleted user.
 *
 * The producers still read which keys are already notified and filter them out,
 * because that keeps the common case to one insert and gives an honest count. The
 * read is not the guarantee: two overlapping runs can both see "not notified" and
 * both insert, which produced a duplicate on 2027-01-02. `notifications_dedupe_key_unread_idx`
 * is the guarantee, and a conflict means the other run won - not an error.
 *
 * `onConflictDoNothing` with no target covers the partial unique index, which a
 * named target cannot express. The returned count is what actually landed, so the
 * cron log reports real work rather than attempted work.
 */
const insertProducerRows = async (rows: (typeof notifications.$inferInsert)[]): Promise<number> => {
  if (rows.length === 0) return 0;

  const attempt = async (batch: (typeof notifications.$inferInsert)[]) =>
    db
      .insert(notifications)
      .values(batch)
      .onConflictDoNothing()
      .returning({ id: notifications.id });

  try {
    return (await attempt(rows)).length;
  } catch (error) {
    /**
     * One deleted user must not silence every other user's alerts.
     *
     * A batch insert is all-or-nothing and `notifications.user_id` has a foreign
     * key. If any candidate's profile was deleted between the account select and
     * this insert - a real race, since nothing locks the two reads together - the
     * whole batch fails with 23503 and every alert in the run is lost. Found by
     * this suite: a profile deleted by a parallel suite turned one dead id into a
     * total failure, and the assertion that caught it was the one about failures,
     * not about counts.
     *
     * On that specific error, drop the rows whose profile is gone and retry once.
     * Anything else propagates: a genuine schema or connection problem should not
     * be retried into silence.
     */
    const code = (error as { cause?: { code?: string } }).cause?.code;
    if (code !== '23503') throw error;

    const userIds = [...new Set(rows.map((row) => row.userId))];
    const alive = await db
      .select({ id: profiles.id })
      .from(profiles)
      .where(inArray(profiles.id, userIds));
    const aliveIds = new Set(alive.map((row) => row.id));

    const survivors = rows.filter((row) => aliveIds.has(row.userId));
    if (survivors.length === 0) return 0;

    logger.warn('[notifications] Skipped alerts for deleted profiles', {
      skipped: rows.length - survivors.length,
    });

    return (await attempt(survivors)).length;
  }
};

/**
 * The notification producers that did not exist.
 *
 * Three of the eight notification types had a read path and no writer, so the
 * settings screen showed an empty list forever: `budget_alert`, `loan_due` and
 * `low_balance`. `emi_reminder` was the one that worked, from the remind-only
 * recurring path.
 *
 * Every producer here follows the same three rules, because the failure mode of a
 * cron-driven notification is not "it never fires" but "it fires every day until
 * somebody mutes the app":
 *
 *   1. **Deduplicate on a stable key, checked in the database.** Each type has a
 *      natural period - a budget alert is per budget per period, a loan reminder is
 *      per loan per due date, a low-balance alert is per account per day. The key
 *      is stored in `notifications.data` and an existing *unread* row suppresses a
 *      new one.
 *   2. **Never fail the whole run.** One user's bad data must not stop the other
 *      nine hundred from being notified, so each producer catches its own errors and
 *      reports a count.
 *   3. **Bound the work.** A query that reads every budget, loan and account in the
 *      database is fine at ten users and a timeout at ten thousand, so each producer
 *      takes a limit and reports when it hit it.
 */

export type ProducerOutcome = {
  budgetAlerts: number;
  loanReminders: number;
  lowBalanceAlerts: number;
  /** True when a producer hit its row limit and did not consider everything. */
  truncated: boolean;
  failures: { producer: string; error: string }[];
};

/** Rows per producer per run. The cron is daily, so this is a day's worth of work. */
const DEFAULT_LIMIT = 500;

/**
 * Balance below which a `low_balance` alert fires, in the account's currency.
 *
 * A fixed number rather than a per-account threshold because there is no column for
 * one, and inventing a settings screen for it is a product decision. Rs 1000 is low
 * enough that a funded account never trips it and high enough that it fires before
 * an account is actually overdrawn. Recorded in PRD 3.12 as the interim rule.
 */
const LOW_BALANCE_THRESHOLD = 1000;

/** A pending loan payment is "due soon" inside this window. */
const LOAN_DUE_WINDOW_DAYS = 7;

/**
 * Sends one alert per budget that is at or over its limit for the current period.
 *
 * Uses `budgetProgress` rather than recomputing, so the number in the notification
 * is the same number the dashboard shows. Two implementations of "how much have I
 * spent against this budget" is how a user ends up being told they are over budget
 * on a screen that says they are under it.
 */
const produceBudgetAlerts = async (limit: number): Promise<number> => {
  /**
   * `budgetProgress` is per user, so this has to fan out. It is the same function the
   * report endpoint uses; the alternative is a second aggregate query here that would
   * have to be kept in agreement with it, and two implementations of "how much have I
   * spent against this budget" is how a user ends up being told they are over budget
   * on a screen that says they are under it.
   *
   * Bounded by `limit` users, not by `limit` budgets: a user with 40 budgets should
   * not crowd out 39 other users.
   */
  const usersWithBudgets = await db
    .selectDistinct({ userId: budgets.userId })
    .from(budgets)
    .where(eq(budgets.isActive, true))
    .limit(limit);

  let sent = 0;

  for (const { userId } of usersWithBudgets) {
    const progress = await budgetProgress(userId);

    /**
     * `percentUsed >= 100` rather than `isOverBudget`, because a budget that has been
     * reached exactly is the moment the user wants to know. `isOverBudget` is strictly
     * greater than the limit and would stay silent on the boundary.
     */
    const reached = progress.filter((row) => row.percentUsed >= 100);
    if (reached.length === 0) continue;

    /**
     * Suppression key: this budget, this period.
     *
     * A budget that stays over its limit for the rest of the month must not produce a
     * notification every day, and a new period must produce a new one - which is why
     * the period is in the key rather than just the budget id. `BudgetProgress`
     * carries `period` (weekly/monthly/...) but not the window's start date, so the
     * key is the budget id plus the period plus the current date truncated to the
     * period's own boundary. See `periodKey` below for why.
     */
    const keys = reached.map((row) => `${row.budgetId}:${periodKey(row.period)}`);

    const existing = await db
      .select({ data: notifications.data })
      .from(notifications)
      .where(
        and(
          eq(notifications.userId, userId),
          eq(notifications.type, 'budget_alert'),
          eq(notifications.isRead, false),
          inArray(sql`${notifications.data}->>'dedupeKey'`, keys)
        )
      );

    const alreadySent = new Set(
      existing
        .map((row) => (row.data as { dedupeKey?: string } | null)?.dedupeKey)
        .filter((key): key is string => Boolean(key))
    );

    const rows = reached
      .filter((row) => !alreadySent.has(`${row.budgetId}:${periodKey(row.period)}`))
      .map((row) => ({
        userId,
        type: 'budget_alert' as const,
        title: row.isOverBudget ? 'Over budget' : 'Budget reached',
        message: row.isOverBudget
          ? `You have spent ${formatAmount(row.spent, row.currency)} of your ${formatAmount(row.limit, row.currency)} budget for ${row.name}.`
          : `You have reached your ${formatAmount(row.limit, row.currency)} budget for ${row.name}.`,
        dedupeKey: `${row.budgetId}:${periodKey(row.period)}`,
        data: {
          dedupeKey: `${row.budgetId}:${periodKey(row.period)}`,
          budgetId: row.budgetId,
          period: row.period,
        },
        isRead: false,
      }));

    /** Counts what landed, so a lost race is not reported as work done. */
    sent += await insertProducerRows(rows);
  }

  return sent;
};

/**
 * Reminds about loan installments due within the window.
 *
 * "Due" is `loans.due_date`, which is the loan's final repayment date rather than
 * the next EMI date - the schema has no per-installment schedule for a loan, only
 * `loan_payments` rows that exist once they are recorded. So this reminds about an
 * approaching final due date, not each EMI.
 *
 * That is a real limitation and is stated in PRD 3.9 rather than papered over with
 * arithmetic that guesses where the user is in their tenure.
 */
const produceLoanReminders = async (limit: number): Promise<number> => {
  const today = todayInIndia();
  const horizon = new Date(Date.now() + LOAN_DUE_WINDOW_DAYS * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);

  const due = await db
    .select({
      id: loans.id,
      userId: loans.userId,
      lender: loans.lender,
      dueDate: loans.dueDate,
      emiAmount: loans.emiAmount,
      currency: loans.currency,
    })
    .from(loans)
    .where(
      and(
        eq(loans.status, 'active'),
        isNotNull(loans.dueDate),
        gte(loans.dueDate, today),
        lte(loans.dueDate, horizon)
      )
    )
    .limit(limit);

  if (due.length === 0) return 0;

  /**
   * One query for every candidate key rather than one per loan. Same pattern as the
   * budget producer and the reason it is worth repeating: a loop of N existence
   * checks is N round trips on the one code path that has no request budget.
   */
  const keys = due.map((loan) => `${loan.id}:${loan.dueDate}`);

  const existing = await db
    .select({ data: notifications.data })
    .from(notifications)
    .where(
      and(
        eq(notifications.type, 'loan_due'),
        eq(notifications.isRead, false),
        inArray(sql`${notifications.data}->>'dedupeKey'`, keys)
      )
    );

  const alreadySent = new Set(
    existing
      .map((row) => (row.data as { dedupeKey?: string } | null)?.dedupeKey)
      .filter((key): key is string => Boolean(key))
  );

  const rows = due
    .filter((loan) => !alreadySent.has(`${loan.id}:${loan.dueDate}`))
    .map((loan) => ({
      userId: loan.userId,
      type: 'loan_due' as const,
      title: 'Loan due soon',
      message: `Your ${loan.lender} loan is due on ${formatDate(loan.dueDate)}. The EMI is ${formatAmount(Number(loan.emiAmount), loan.currency)}.`,
      dedupeKey: `${loan.id}:${loan.dueDate}`,
      data: {
        dedupeKey: `${loan.id}:${loan.dueDate}`,
        loanId: loan.id,
        dueDate: loan.dueDate,
      },
      isRead: false,
    }));

  if (rows.length === 0) return 0;

  return insertProducerRows(rows);
};

/**
 * Flags accounts whose balance has fallen below the threshold.
 *
 * Only non-archived accounts with a positive-but-low balance. A negative balance is
 * a different problem (an overdraft or a credit card, where negative is normal) and
 * alerting on it every day would be noise the user cannot act on.
 *
 * Deduplicated per account per day, so a balance that stays low for a week produces
 * one alert a day rather than one per cron run.
 */
const produceLowBalanceAlerts = async (limit: number): Promise<number> => {
  const low = await db
    .select({
      id: accounts.id,
      userId: accounts.userId,
      name: accounts.name,
      balance: accounts.balance,
      currency: accounts.currency,
    })
    .from(accounts)
    .where(
      and(
        eq(accounts.isArchived, false),
        gte(accounts.balance, '0'),
        lte(accounts.balance, LOW_BALANCE_THRESHOLD.toString())
      )
    )
    .limit(limit);

  if (low.length === 0) return 0;

  const today = todayInIndia();
  const keys = low.map((account) => `${account.id}:${today}`);

  const existing = await db
    .select({ data: notifications.data })
    .from(notifications)
    .where(
      and(
        eq(notifications.type, 'low_balance'),
        eq(notifications.isRead, false),
        inArray(sql`${notifications.data}->>'dedupeKey'`, keys)
      )
    );

  const alreadySent = new Set(
    existing
      .map((row) => (row.data as { dedupeKey?: string } | null)?.dedupeKey)
      .filter((key): key is string => Boolean(key))
  );

  const rows = low
    .filter((account) => !alreadySent.has(`${account.id}:${today}`))
    .map((account) => ({
      userId: account.userId,
      type: 'low_balance' as const,
      title: 'Low balance',
      message: `Your ${account.name} account is down to ${formatAmount(Number(account.balance), account.currency)}.`,
      dedupeKey: `${account.id}:${today}`,
      data: { dedupeKey: `${account.id}:${today}`, accountId: account.id },
      isRead: false,
    }));

  if (rows.length === 0) return 0;

  return insertProducerRows(rows);
};

/**
 * A stable key for the current budget period, so a weekly budget resets its
 * suppression on Monday rather than at midnight every day.
 *
 * `BudgetProgress` reports the period type, not the window it resolved to, so the
 * boundary is recomputed here. This mirrors `getBudgetPeriodRange` without importing
 * it: that helper returns Dates and is used to build queries, and the only thing
 * needed here is a string that changes exactly when the period does.
 */
const periodKey = (period: BudgetProgress['period']): string => {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();

  switch (period) {
    case 'weekly': {
      /**
       * ISO-ish week: days since the epoch divided by seven. The exact week boundary
       * (Sunday vs Monday) does not matter as long as it is stable, because the key's
       * only job is to change once per week.
       */
      const days = Math.floor(now.getTime() / 86_400_000);
      return `${year}-w${Math.floor(days / 7)}`;
    }
    case 'yearly':
      return `${year}`;
    case 'monthly':
    default:
      return `${year}-${String(month + 1).padStart(2, '0')}`;
  }
};

const formatAmount = (amount: number, currency: string): string =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency,
    maximumFractionDigits: 2,
  }).format(amount);

const formatDate = (value: string): string =>
  new Date(`${value}T00:00:00`).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

/**
 * Runs every producer, isolating failures.
 *
 * Each one is wrapped because a failure in one must not prevent the others: a user
 * with a malformed loan should still get their budget alert. The failure is reported
 * in the response and logged, so a cron that silently stopped producing is visible
 * rather than inferred from an empty notification list.
 */
export const produceNotifications = async ({
  limit = DEFAULT_LIMIT,
}: { limit?: number } = {}): Promise<ProducerOutcome> => {
  const outcome: ProducerOutcome = {
    budgetAlerts: 0,
    loanReminders: 0,
    lowBalanceAlerts: 0,
    truncated: false,
    failures: [],
  };

  const producers: { name: string; run: () => Promise<number>; assign: (n: number) => void }[] = [
    {
      name: 'budget_alert',
      run: () => produceBudgetAlerts(limit),
      assign: (n) => {
        outcome.budgetAlerts = n;
      },
    },
    {
      name: 'loan_due',
      run: () => produceLoanReminders(limit),
      assign: (n) => {
        outcome.loanReminders = n;
      },
    },
    {
      name: 'low_balance',
      run: () => produceLowBalanceAlerts(limit),
      assign: (n) => {
        outcome.lowBalanceAlerts = n;
      },
    },
  ];

  for (const producer of producers) {
    try {
      const count = await producer.run();
      producer.assign(count);
      if (count >= limit) outcome.truncated = true;
    } catch (error) {
      const cause = (error as { cause?: { message?: string; code?: string } }).cause;
      /**
       * The cause, not just the wrapper.
       *
       * Drizzle's message is `Failed query: insert into ...`, which names the
       * statement and nothing about why it failed. Logging only that made a
       * foreign-key violation read as an unexplained insert failure until the
       * cause was dug out by hand.
       */
      const message =
        (cause?.message ?? (error instanceof Error ? error.message : String(error))) +
        (cause?.code ? ` (${cause.code})` : '');
      outcome.failures.push({ producer: producer.name, error: message });
      logger.error('Notification producer failed', { producer: producer.name, error: message });
    }
  }

  return outcome;
};
