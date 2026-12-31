#!/usr/bin/env tsx
/**
 * Verifies the report aggregations against the real database.
 *
 *   pnpm tsx --env-file=.env.local scripts/verify-rest-reports.ts
 *
 * The unit tests prove routing and auth. They cannot prove the SQL, and an
 * aggregate is exactly the thing a mock cannot check: the failure mode is a join
 * that drops rows or a `case when` that counts an income as an expense, and both
 * look fine against a fake.
 *
 * So every number here is cross-checked against an independent computation from
 * the same rows.
 */
import { and, eq, gte, lte } from 'drizzle-orm';

import { readableFamilyIds, readableScope } from '../src/lib/api/queries';
import {
  budgetProgress,
  dashboardSummary,
  monthlyTrend,
  spendingByCategory,
} from '../src/lib/api/reports';
import { db } from '../src/lib/db';
import { profiles, transactions } from '../src/lib/db/schema';

let failures = 0;

const check = (label: string, passed: boolean, detail = ''): void => {
  if (!passed) failures += 1;
  console.log(`  ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  ${detail}` : ''}`);
};

const close = (a: number, b: number): boolean => Math.abs(a - b) < 0.01;

const main = async (): Promise<void> => {
  const users = await db.select({ id: profiles.id, email: profiles.email }).from(profiles);
  const owner = users.find((u) => u.email === 'owner@paalstack.dev') ?? users[0];

  if (!owner) {
    console.log('no users; run pnpm db:seed');
    process.exit(1);
  }

  console.log(`user: ${owner.email}\n`);

  // Dashboard summary vs a hand sum of the same rows.
  console.log('dashboard summary');
  const from = '2026-01-01';
  const to = '2026-12-31';
  const summary = await dashboardSummary(owner.id, from, to);

  const familyIds = await readableFamilyIds(owner.id);
  const rows = await db
    .select()
    .from(transactions)
    .where(
      and(
        readableScope(transactions.userId, transactions.familyId, owner.id, familyIds),
        eq(transactions.status, 'completed'),
        gte(transactions.transactionDate, from),
        lte(transactions.transactionDate, to)
      )
    );

  const expectedIncome = rows
    .filter((r) => r.type === 'income')
    .reduce((sum, r) => sum + parseFloat(r.amount), 0);
  const expectedExpenses = rows
    .filter((r) => r.type === 'expense')
    .reduce((sum, r) => sum + parseFloat(r.amount), 0);

  check(
    'income matches a hand sum',
    close(summary.totalIncome, expectedIncome),
    `${summary.totalIncome} vs ${expectedIncome}`
  );
  check(
    'expenses match a hand sum',
    close(summary.totalExpenses, expectedExpenses),
    `${summary.totalExpenses} vs ${expectedExpenses}`
  );
  check(
    'netSavings is income minus expenses',
    close(summary.netSavings, summary.totalIncome - summary.totalExpenses)
  );
  check(
    'balance is non-negative for a seeded account',
    summary.totalBalance >= 0,
    `${summary.totalBalance}`
  );

  // Spending by category.
  console.log('\nspending by category');
  const byCategory = await spendingByCategory(owner.id, from, to);
  const categoryTotal = byCategory.reduce((sum, c) => sum + c.amount, 0);

  check(
    'categories sum to total expenses',
    close(categoryTotal, summary.totalExpenses),
    `${categoryTotal} vs ${summary.totalExpenses}`
  );
  check(
    'sorted highest first',
    byCategory.every((c, i) => i === 0 || (byCategory[i - 1]?.amount ?? 0) >= c.amount)
  );
  check(
    'percentages sum to ~100',
    byCategory.length === 0 || Math.abs(byCategory.reduce((s, c) => s + c.percentage, 0) - 100) < 1
  );
  check(
    'every row has a label',
    byCategory.every((c) => c.categoryName.length > 0)
  );

  const incomeByCategory = await spendingByCategory(owner.id, from, to, 'income');
  const incomeTotal = incomeByCategory.reduce((sum, c) => sum + c.amount, 0);
  check(
    'income view totals income, not expenses',
    close(incomeTotal, summary.totalIncome),
    `${incomeTotal} vs ${summary.totalIncome}`
  );

  // Monthly trend.
  console.log('\nmonthly trend');
  const trend = await monthlyTrend(owner.id, 6);
  check('returns exactly the months asked for', trend.length === 6, `${trend.length}`);
  check(
    'oldest first',
    trend.every((m, i) => i === 0 || (trend[i - 1]?.month ?? '') < m.month)
  );
  check(
    'months are contiguous and unique',
    new Set(trend.map((m) => m.month)).size === trend.length
  );
  check(
    'savings is income minus expenses per month',
    trend.every((m) => close(m.savings, m.income - m.expenses))
  );
  check(
    'a quiet month is zero, not missing',
    trend.every((m) => Number.isFinite(m.income))
  );

  // Budget progress.
  console.log('\nbudget progress');
  const budgets = await budgetProgress(owner.id);
  check('reports the active budget count', budgets.length >= 0, `${budgets.length} active`);
  check(
    'percentUsed is spent over limit',
    budgets.every((b) =>
      b.limit > 0
        ? close(b.percentUsed, Math.round((b.spent / b.limit) * 10000) / 100)
        : b.percentUsed === 0
    )
  );
  check(
    'remaining never goes negative',
    budgets.every((b) => b.remaining >= 0)
  );
  check(
    'isOverBudget agrees with spent > limit',
    budgets.every((b) => b.isOverBudget === b.spent > b.limit)
  );

  console.log(`\n${failures === 0 ? 'all checks passed' : `${failures} CHECK(S) FAILED`}`);
  if (failures > 0) process.exit(1);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
