import { and, eq, gte, inArray, lte, ne } from 'drizzle-orm';

import { readableFamilyIds, readableScope } from '@/lib/api/queries';
import { db } from '@/lib/db';
import {
  accounts,
  cashflowSettings,
  loans,
  recurringTransactions,
  transactions,
} from '@/lib/db/schema';
import { todayInIndia } from '@/lib/utils/today';

import { type Forecast } from './forecast';
import { toMinor, type Minor } from './money';
import { classifyObligation, nextEmiDate, nonEmpty } from './obligations';
import { type ExpectedCredit, type Obligation } from './types';

/**
 * Loads the rows a forecast needs, and turns them into obligations and credits.
 *
 * This is the only place in the cash-flow feature that touches the database, and
 * it does one job: read what the user already entered and describe it in the
 * vocabulary the pure engine understands. Every decision about *what to do* with
 * those numbers lives in `forecast.ts`, `bounce-risk.ts` and `next-action.ts`,
 * which have no query in them and are therefore testable to the paisa.
 *
 * Three modelling choices, each forced by the schema as it exists rather than as
 * it should be:
 *
 *   1. **A loan has no per-instalment schedule.** `loans.due_date` is the final
 *      repayment date, not the next EMI. So an EMI obligation's date is derived
 *      from the loan's start date's day-of-month, rolled forward to the next
 *      occurrence. That is stated as `estimated` in the forecast, because it is a
 *      projection and the product is not allowed to claim certainty it lacks.
 *   2. **Reminder-only schedules are obligations too.** `autoPost: false` means
 *      the user pays it themselves, and it still has to be in the calendar and in
 *      the forecast: a rent the user pays by hand bounces just as hard.
 *   3. **A credit card account's balance is a liability.** Its `balance` is
 *      negative money in this schema's convention (spend reduces it), so the
 *      forecast's starting balance sums only accounts that hold positive money,
 *      and the card balance is carried separately as a bill.
 */

export type CashflowSettings = {
  safetyBuffer: Minor;
  lowBalanceThreshold: Minor;
  salaryDay: number | null;
  forecastHorizonDays: number;
  bounceWarningDays: number;
  notifyInApp: boolean;
  notifyEmail: boolean;
  notifyPush: boolean;
  weeklyVerdictEnabled: boolean;
  verdictLanguage: string;
};

const DEFAULT_SETTINGS: CashflowSettings = {
  safetyBuffer: 0,
  lowBalanceThreshold: 0,
  salaryDay: null,
  forecastHorizonDays: 45,
  bounceWarningDays: 3,
  notifyInApp: true,
  notifyEmail: true,
  notifyPush: false,
  weeklyVerdictEnabled: true,
  verdictLanguage: 'en',
};

/**
 * The user's settings, or the defaults.
 *
 * Read-only: it does not create the row. A `GET` that writes is a `GET` that
 * fails behind a read replica and surprises anybody caching it. The row is
 * created when the user first saves a setting, and until then every default here
 * is the right answer for somebody who has never opened the screen.
 */
export const getCashflowSettings = async (userId: string): Promise<CashflowSettings> => {
  const row = await db.query.cashflowSettings.findFirst({
    where: eq(cashflowSettings.userId, userId),
  });

  if (!row) return DEFAULT_SETTINGS;

  return {
    safetyBuffer: toMinor(row.safetyBuffer),
    lowBalanceThreshold: toMinor(row.lowBalanceThreshold),
    salaryDay: row.salaryDay,
    forecastHorizonDays: row.forecastHorizonDays,
    bounceWarningDays: row.bounceWarningDays,
    notifyInApp: row.notifyInApp,
    notifyEmail: row.notifyEmail,
    notifyPush: row.notifyPush,
    weeklyVerdictEnabled: row.weeklyVerdictEnabled,
    verdictLanguage: row.verdictLanguage,
  };
};

export { classifyObligation, nextEmiDate } from './obligations';

export type CashflowInputs = {
  today: string;
  currency: string;
  startingBalance: Minor;
  obligations: Obligation[];
  credits: ExpectedCredit[];
  settings: CashflowSettings;
  /** Spend per day over the recent window, for the allowance. */
  spendByDay: Map<string, Minor>;
  /** Total spent today so far, for the safe-to-spend line. */
  spentToday: Minor;
  /** True when the user has no accounts at all, so the UI can say why it is empty. */
  hasAccounts: boolean;
};

/**
 * Everything the forecast needs, in one pass.
 *
 * Read scope matches the rest of the app: the caller's own rows plus the families
 * they can read, through `readableScope`. A forecast built from rows the user
 * cannot open on the transactions screen would be a data leak wearing a summary.
 */
export const loadCashflowInputs = async (userId: string): Promise<CashflowInputs> => {
  const today = todayInIndia();
  const settings = await getCashflowSettings(userId);
  const familyIds = await readableFamilyIds(userId);

  /** The spend window is the same 90 days the allowance uses, plus today. */
  const spendWindowStart = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);

  const [accountRows, loanRows, recurringRows, spendRows, todayRows] = await Promise.all([
    db
      .select()
      .from(accounts)
      .where(
        and(
          eq(accounts.isArchived, false),
          readableScope(accounts.userId, accounts.familyId, userId, familyIds)
        )
      ),

    db
      .select()
      .from(loans)
      .where(
        and(
          eq(loans.status, 'active'),
          readableScope(loans.userId, loans.familyId, userId, familyIds)
        )
      ),

    db
      .select()
      .from(recurringTransactions)
      .where(
        and(
          eq(recurringTransactions.isActive, true),
          /**
           * Expenses only. A recurring income row is a credit, and counting it as
           * an obligation would subtract the salary from the balance it is meant
           * to arrive in.
           */
          ne(recurringTransactions.type, 'income'),
          eq(recurringTransactions.userId, userId)
        )
      ),

    db
      .select({
        date: transactions.transactionDate,
        amount: transactions.amount,
      })
      .from(transactions)
      .where(
        and(
          eq(transactions.type, 'expense'),
          eq(transactions.status, 'completed'),
          gte(transactions.transactionDate, spendWindowStart),
          lte(transactions.transactionDate, today),
          readableScope(transactions.userId, transactions.familyId, userId, familyIds)
        )
      ),

    db
      .select({ amount: transactions.amount })
      .from(transactions)
      .where(
        and(
          eq(transactions.type, 'expense'),
          eq(transactions.status, 'completed'),
          eq(transactions.transactionDate, today),
          readableScope(transactions.userId, transactions.familyId, userId, familyIds)
        )
      ),
  ]);

  /**
   * Only accounts that hold money count toward the balance the debits come from.
   *
   * A credit card's balance is debt, not cash. Summing it would make the forecast
   * report a lower starting balance than the user has in their bank, and every
   * bounce warning after that would be wrong in the pessimistic direction, which
   * is the direction that makes people stop trusting the app.
   */
  const cashAccounts = accountRows.filter(
    (account) => account.type !== 'credit_card' && account.type !== 'loan'
  );
  const startingBalance = cashAccounts.reduce(
    (total, account) => total + toMinor(account.balance),
    0
  );

  const currency = cashAccounts[0]?.currency ?? accountRows[0]?.currency ?? 'INR';

  const accountById = new Map(accountRows.map((account) => [account.id, account]));

  const recurringObligations: Obligation[] = recurringRows
    .filter((row) => row.nextRunDate >= today)
    .map((row) => {
      const account = accountById.get(row.accountId);
      return {
        id: `recurring:${row.id}:${row.nextRunDate}`,
        kind: classifyObligation({
          categoryName: row.notes,
          notes: row.notes,
          accountType: account?.type ?? null,
        }),
        name: nonEmpty(row.notes) ?? 'Scheduled payment',
        amount: toMinor(row.amount),
        currency: row.currency,
        dueDate: row.nextRunDate,
        accountId: row.accountId,
        source: 'recurring' as const,
        sourceId: row.id,
        autoPost: row.autoPost,
      };
    });

  const loanObligations: Obligation[] = [];

  for (const loan of loanRows) {
    const due = nextEmiDate({ today, startDate: loan.startDate, dueDate: loan.dueDate });
    if (!due) continue;

    loanObligations.push({
      id: `loan:${loan.id}:${due}`,
      kind: loan.type === 'credit_card' ? 'credit_card' : 'emi',
      name: `${loan.lender} ${loan.type === 'credit_card' ? 'card' : 'EMI'}`,
      amount: toMinor(loan.emiAmount),
      currency: loan.currency,
      dueDate: due,
      accountId: loan.accountId,
      source: 'loan',
      sourceId: loan.id,
      autoPost: true,
    });
  }

  /**
   * Income rows need their own read.
   *
   * The recurring query above filters to expenses, because the two lists have
   * opposite signs in the forecast and one query returning both would put the sign
   * decision in a `.map`. Kept as a separate statement so the intent is in the SQL.
   */
  const credits: ExpectedCredit[] = [];
  const incomeRows = await db
    .select()
    .from(recurringTransactions)
    .where(
      and(
        eq(recurringTransactions.isActive, true),
        eq(recurringTransactions.type, 'income'),
        eq(recurringTransactions.userId, userId),
        gte(recurringTransactions.nextRunDate, today)
      )
    );

  for (const row of incomeRows) {
    credits.push({
      id: `recurring:${row.id}:${row.nextRunDate}`,
      name: nonEmpty(row.notes) ?? 'Expected income',
      amount: toMinor(row.amount),
      currency: row.currency,
      date: row.nextRunDate,
      source: 'recurring',
      sourceId: row.id,
    });
  }

  const spendByDay = new Map<string, Minor>();
  for (const row of spendRows) {
    spendByDay.set(row.date, (spendByDay.get(row.date) ?? 0) + toMinor(row.amount));
  }

  return {
    today,
    currency,
    startingBalance,
    obligations: [...recurringObligations, ...loanObligations],
    credits,
    settings,
    spendByDay,
    spentToday: todayRows.reduce((total, row) => total + toMinor(row.amount), 0),
    hasAccounts: accountRows.length > 0,
  };
};

/** The account rows a forecast was built from, for the screen that shows them. */
export const loadCashAccounts = async (userId: string) => {
  const familyIds = await readableFamilyIds(userId);
  return db
    .select()
    .from(accounts)
    .where(
      and(
        eq(accounts.isArchived, false),
        inArray(accounts.type, ['checking', 'savings', 'cash', 'other', 'investment']),
        readableScope(accounts.userId, accounts.familyId, userId, familyIds)
      )
    );
};

export type { Forecast };
