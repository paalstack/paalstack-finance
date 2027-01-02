import { and, eq, gte, lte } from 'drizzle-orm';

import { readableFamilyIds, readableScope } from '@/lib/api/queries';
import { db } from '@/lib/db';
import { accounts, categories, loans, recurringTransactions, transactions } from '@/lib/db/schema';
import { todayInIndia } from '@/lib/utils/today';

import { buildCalendarMonth, currentMonthKey, shiftMonth, type CalendarMonth } from './calendar';
import { toMinor } from './money';

/**
 * Reads one month of obligations for the calendar.
 *
 * Same read scope as everywhere else: the caller's rows plus the families they can
 * read. The loan query includes `closed` loans because a loan that closed *during*
 * this month still had an EMI in it, and hiding it would make the month's total
 * disagree with the statement the user is looking at.
 */
export const loadCalendarMonth = async (
  userId: string,
  { month, today = todayInIndia() }: { month?: string; today?: string }
): Promise<CalendarMonth> => {
  const familyIds = await readableFamilyIds(userId);
  const monthKey = month ?? currentMonthKey(today);
  const from = `${monthKey}-01`;
  const to = `${monthKey}-31`;

  const [recurringRows, loanRows, postedRows] = await Promise.all([
    db
      .select({
        id: recurringTransactions.id,
        type: recurringTransactions.type,
        amount: recurringTransactions.amount,
        currency: recurringTransactions.currency,
        notes: recurringTransactions.notes,
        frequency: recurringTransactions.frequency,
        nextRunDate: recurringTransactions.nextRunDate,
        endDate: recurringTransactions.endDate,
        isActive: recurringTransactions.isActive,
        autoPost: recurringTransactions.autoPost,
        accountId: recurringTransactions.accountId,
        categoryName: categories.name,
        accountType: accounts.type,
      })
      .from(recurringTransactions)
      .leftJoin(categories, eq(recurringTransactions.categoryId, categories.id))
      .leftJoin(accounts, eq(recurringTransactions.accountId, accounts.id))
      .where(eq(recurringTransactions.userId, userId)),

    db
      .select({
        id: loans.id,
        lender: loans.lender,
        type: loans.type,
        emiAmount: loans.emiAmount,
        currency: loans.currency,
        startDate: loans.startDate,
        dueDate: loans.dueDate,
        status: loans.status,
        accountId: loans.accountId,
      })
      .from(loans)
      .where(readableScope(loans.userId, loans.familyId, userId, familyIds)),

    /**
     * Recurring rows that already posted inside the month.
     *
     * Read from `transactions.recurring_id` rather than from a status column,
     * because the transaction is the record that the money moved. A schedule that
     * posted and was then edited still shows as posted, which is correct: the money
     * left the account.
     */
    db
      .select({ recurringId: transactions.recurringId })
      .from(transactions)
      .where(
        and(
          eq(transactions.userId, userId),
          eq(transactions.isRecurring, true),
          gte(transactions.transactionDate, from),
          lte(transactions.transactionDate, to)
        )
      ),
  ]);

  const postedRecurringIds = new Set(
    postedRows.map((row) => row.recurringId).filter((id): id is string => Boolean(id))
  );

  return buildCalendarMonth({
    month: monthKey,
    today,
    recurring: recurringRows,
    loans: loanRows,
    postedRecurringIds,
  });
};

/**
 * The month key a client asked for, or this month.
 *
 * Validated rather than trusted: an unvalidated `?month=` is passed straight into a
 * date parse, and `2027-13` produces an Invalid Date that throws inside `date-fns`
 * with a message about nothing the caller can act on. A 422 naming the format is the
 * honest answer.
 */
export const parseMonthParam = (
  raw: string | null
): { ok: true; month: string | null } | { ok: false } => {
  if (raw === null || raw === '') return { ok: true, month: null };
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(raw)) return { ok: false };
  return { ok: true, month: raw };
};

export { shiftMonth, toMinor };
