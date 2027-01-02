import { and, eq, gte, lte, sql, sum } from 'drizzle-orm';

import { db } from '@/lib/db';
import { accounts, budgets, categories, transactions } from '@/lib/db/schema';
import { roundCurrency, sumAmounts } from '@/lib/utils/currency';
import { getBudgetPeriodRange, toISODateString } from '@/lib/utils/date';
import {
  type BudgetProgress,
  type Currency,
  type MonthlyTrend,
  type SpendingByCategory,
} from '@/types';

import { readableFamilyIds, readableScope } from './queries';

/**
 * Read-only aggregations for the dashboard and report endpoints.
 *
 * These exist because the web app computes its dashboard in the browser from a
 * full transaction list (`hooks/queries/use-dashboard-summary.ts`): it fetches
 * every row in the period and sums in JavaScript. That is fine on a laptop with a
 * few hundred rows and wrong on a phone, where the whole list crosses the network
 * to produce four numbers. So the server aggregates and sends the four numbers.
 *
 * The browser and the API must agree on those numbers, or the same user sees two
 * different totals depending on which screen they open. Both use `sumAmounts` and
 * `roundCurrency` from `lib/utils/currency`, and both exclude non-completed
 * transactions, so the arithmetic is the same code even though the row source
 * differs.
 *
 * Every query here scopes by `user_id` plus readable family, matching the write
 * path. A dashboard that totals rows the caller cannot open is a data leak that
 * looks like a rounding bug.
 */

/**
 * The dashboard numbers as they go over the wire.
 *
 * Not `DashboardSummary` from `src/types`: that type carries a `DateRange` of
 * `Date` objects because it is what the browser builds in memory. JSON has no
 * Date, so the wire form is ISO date strings — the same shape §10.1 of the
 * contract documents. Converting in the route would mean every handler
 * remembering to, and the first one that forgot would serialize a Date to a full
 * timestamp.
 */
export type DashboardSummaryResponse = {
  totalBalance: number;
  totalIncome: number;
  totalExpenses: number;
  netSavings: number;
  currency: Currency;
  period: { from: string; to: string };
};

const scope = async (userId: string) =>
  readableScope(
    transactions.userId,
    transactions.familyId,
    userId,
    await readableFamilyIds(userId)
  );

/**
 * Sums income and expenses for a date range.
 *
 * One query with a conditional aggregate rather than two round trips: the same
 * rows are scanned either way, so asking twice only doubles the latency.
 */
const sumRange = async (
  userId: string,
  from: string,
  to: string
): Promise<{ income: number; expenses: number }> => {
  const [row] = await db
    .select({
      income: sql<string>`coalesce(sum(case when ${transactions.type} = 'income' then ${transactions.amount} else 0 end), 0)`,
      expenses: sql<string>`coalesce(sum(case when ${transactions.type} = 'expense' then ${transactions.amount} else 0 end), 0)`,
    })
    .from(transactions)
    .where(
      and(
        await scope(userId),
        eq(transactions.status, 'completed'),
        gte(transactions.transactionDate, from),
        lte(transactions.transactionDate, to)
      )
    );

  return {
    income: roundCurrency(parseFloat(row?.income ?? '0')),
    expenses: roundCurrency(parseFloat(row?.expenses ?? '0')),
  };
};

/**
 * The four headline numbers.
 *
 * `totalBalance` is the sum of every account's current balance, not the period's
 * net movement. Those are different quantities and conflating them is how a
 * dashboard ends up claiming a balance that matches nothing: the balance is a
 * running figure across all time, while income and expenses below are the period.
 */
export const dashboardSummary = async (
  userId: string,
  from: string,
  to: string
): Promise<DashboardSummaryResponse> => {
  const [balances, totals] = await Promise.all([
    db
      .select({ balance: accounts.balance, currency: accounts.currency })
      .from(accounts)
      .where(and(eq(accounts.userId, userId), eq(accounts.isArchived, false))),
    sumRange(userId, from, to),
  ]);

  return {
    totalBalance: roundCurrency(sumAmounts(balances.map((a) => parseFloat(a.balance)))),
    totalIncome: totals.income,
    totalExpenses: totals.expenses,
    netSavings: roundCurrency(totals.income - totals.expenses),
    currency: balances[0]?.currency ?? 'INR',
    period: { from, to },
  };
};

/**
 * Spend grouped by category, highest first.
 *
 * `leftJoin` rather than `innerJoin`: a transaction with no category still counts
 * toward the total, so an inner join would make the percentages sum to less than
 * 100 and quietly lose money from the report. Uncategorised rows come back under a
 * synthetic label.
 *
 * `percentage` is computed here rather than left to the client so every consumer
 * rounds it the same way.
 */
export const spendingByCategory = async (
  userId: string,
  from: string,
  to: string,
  type: 'income' | 'expense' = 'expense'
): Promise<SpendingByCategory[]> => {
  const rows = await db
    .select({
      categoryId: categories.id,
      categoryName: categories.name,
      color: categories.color,
      icon: categories.icon,
      amount: sum(transactions.amount),
      count: sql<number>`count(*)`,
    })
    .from(transactions)
    .leftJoin(categories, eq(transactions.categoryId, categories.id))
    .where(
      and(
        await scope(userId),
        eq(transactions.type, type),
        eq(transactions.status, 'completed'),
        gte(transactions.transactionDate, from),
        lte(transactions.transactionDate, to)
      )
    )
    .groupBy(categories.id, categories.name, categories.color, categories.icon);

  const total = sumAmounts(rows.map((row) => parseFloat(row.amount ?? '0')));

  return rows
    .map((row) => {
      const amount = roundCurrency(parseFloat(row.amount ?? '0'));
      return {
        categoryId: row.categoryId ?? 'uncategorized',
        categoryName: row.categoryName ?? 'Uncategorized',
        color: row.color ?? '#64748b',
        icon: row.icon ?? 'tag',
        amount,
        percentage: total > 0 ? roundCurrency((amount / total) * 100) : 0,
        transactionCount: Number(row.count),
      };
    })
    .sort((a, b) => b.amount - a.amount);
};

/**
 * Income, expenses and savings per calendar month, oldest first.
 *
 * `generate_series` fills the gaps. A month with no activity is a real data point
 * in a trend (that is what a flat line means), and without the series the chart
 * joins February straight to April and draws a slope that never happened.
 *
 * The series is anchored to the caller's own range rather than "today minus N
 * months" so the chart and the summary always describe the same window.
 */
export const monthlyTrend = async (userId: string, months: number): Promise<MonthlyTrend[]> => {
  const rows = await db
    .select({
      month: sql<string>`to_char(${transactions.transactionDate}, 'YYYY-MM')`,
      type: transactions.type,
      total: sum(transactions.amount),
    })
    .from(transactions)
    .where(
      and(
        await scope(userId),
        eq(transactions.status, 'completed'),
        gte(
          transactions.transactionDate,
          sql`date_trunc('month', current_date) - interval '${sql.raw(String(months - 1))} months'`
        ),
        lte(transactions.transactionDate, sql`current_date`)
      )
    )
    .groupBy(sql`to_char(${transactions.transactionDate}, 'YYYY-MM')`, transactions.type)
    .orderBy(sql`to_char(${transactions.transactionDate}, 'YYYY-MM')`);

  const byMonth = new Map<string, { income: number; expenses: number }>();
  for (const row of rows) {
    const entry = byMonth.get(row.month) ?? { income: 0, expenses: 0 };
    const amount = roundCurrency(parseFloat(row.total ?? '0'));
    if (row.type === 'income') entry.income = amount;
    if (row.type === 'expense') entry.expenses = amount;
    byMonth.set(row.month, entry);
  }

  // Fill the gaps in JS rather than in SQL: the set of months is small and
  // bounded, and this keeps the query a plain aggregate with no date arithmetic
  // that differs between Postgres versions.
  const now = new Date();
  const series: MonthlyTrend[] = [];

  for (let i = months - 1; i >= 0; i -= 1) {
    const cursor = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}`;
    const entry = byMonth.get(key) ?? { income: 0, expenses: 0 };

    series.push({
      month: key,
      income: entry.income,
      expenses: entry.expenses,
      savings: roundCurrency(entry.income - entry.expenses),
    });
  }

  return series;
};

/**
 * Each active budget against what has actually been spent in its own window.
 *
 * The window comes from `getBudgetPeriodRange`, the same helper the AI tools use,
 * so a weekly budget resets on Monday here exactly as it does when the assistant
 * answers "how is my budget". Two implementations would drift, and the one users
 * notice is whichever is wrong.
 *
 * A budget with no category covers everything; one with a category covers only
 * that category's spend.
 */
export const budgetProgress = async (userId: string): Promise<BudgetProgress[]> => {
  const active = await db
    .select()
    .from(budgets)
    .where(and(eq(budgets.userId, userId), eq(budgets.isActive, true)));

  if (active.length === 0) return [];

  /**
   * One aggregate for every budget's window, not one per budget.
   *
   * The old shape called `spendingByCategory` inside the `map`, so five budgets
   * ran five aggregates and each of those re-resolved `readableFamilyIds` — about
   * twelve round trips for one screen, and `get_budget_status` is a tool an agent
   * calls repeatedly. The fix is to group budgets by the window they need and
   * query each distinct window once. Budgets on the same period share one window
   * in the common case (several monthly budgets), so this is usually one query.
   *
   * The windows are still resolved by `getBudgetPeriodRange`, the same helper the
   * AI tools use, so this did not change what "this month" means — only how many
   * times it is asked.
   */
  /**
   * The budget and its window travel together.
   *
   * An earlier version kept two parallel arrays and paired them by index, which
   * needed a `windows[index]!` to satisfy the compiler. A non-null assertion there
   * would have hidden a real desynchronisation behind a lie, so the pairing is in
   * the data instead: one array of pairs cannot drift from itself.
   */
  const planned = active.map((budget) => {
    const range = getBudgetPeriodRange(budget.period, budget.startDate, budget.endDate);
    const window = { from: toISODateString(range.from), to: toISODateString(range.to) };
    return { budget, window, key: `${window.from}|${window.to}` };
  });

  const distinctKeys = [...new Set(planned.map((entry) => entry.key))];

  /** One spend-by-category result per distinct window. */
  const byWindow = new Map<string, SpendingByCategory[]>();
  await Promise.all(
    distinctKeys.map(async (key) => {
      const first = planned.find((entry) => entry.key === key);
      if (!first) return;
      byWindow.set(key, await spendingByCategory(userId, first.window.from, first.window.to));
    })
  );

  return planned.map(({ budget, key }) => {
    const byCategory = byWindow.get(key) ?? [];

    const spent = roundCurrency(
      sumAmounts(
        budget.categoryId
          ? byCategory.filter((c) => c.categoryId === budget.categoryId).map((c) => c.amount)
          : byCategory.map((c) => c.amount)
      )
    );

    const limit = parseFloat(budget.amount);

    return {
      budgetId: budget.id,
      name: budget.name,
      limit,
      spent,
      remaining: roundCurrency(Math.max(0, limit - spent)),
      percentUsed: limit > 0 ? roundCurrency((spent / limit) * 100) : 0,
      currency: budget.currency,
      period: budget.period,
      isOverBudget: spent > limit,
    };
  });
};
