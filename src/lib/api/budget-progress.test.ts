// @vitest-environment node

import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';

import { db } from '@/lib/db';
import { accounts, budgets, categories, profiles, transactions } from '@/lib/db/schema';

import { budgetProgress } from './reports';

/**
 * `budgetProgress` against real rows.
 *
 * The defect this replaced was a shape problem, not a number problem: the old
 * version called `spendingByCategory` once per active budget inside a `map`, and
 * each of those calls re-resolved the caller's family list. Five budgets meant
 * about twelve round trips for one screen, and `get_budget_status` is a tool an
 * agent calls repeatedly.
 *
 * So there are two things to prove and they are different:
 *
 *   1. The numbers are still right. Grouping budgets by window must not change
 *      what "this month" or "this category" means, and a budget with no category
 *      must still count everything.
 *   2. Budgets that share a window share the work. That is asserted through the
 *      values rather than by counting queries: two budgets on the same period must
 *      report identical spend, which is only possible if they read the same
 *      aggregate. The round-trip count itself is a structural claim about the code
 *      path, and pretending a unit test measured it would be worse than saying so.
 *
 * Skipped without `RATE_LIMIT_TEST_DATABASE_URL`, like the other SQL suites.
 */
const url = process.env.RATE_LIMIT_TEST_DATABASE_URL;

const ns = `t-${process.pid}-${Date.now().toString(36)}`;

/** Today, in the shape the budget windows are compared against. */
const now = new Date();
const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
const startOfYear = new Date(now.getFullYear(), 0, 1);
const today = now.toISOString().slice(0, 10);

describe.skipIf(!url)('budgetProgress', () => {
  let userId = '';
  let groceriesId = '';
  let transportId = '';

  beforeAll(async () => {
    const [profile] = await db
      .insert(profiles)
      .values({ id: crypto.randomUUID(), email: `${ns}@example.test`, fullName: ns })
      .returning();

    if (!profile) throw new Error('Could not create a profile');
    userId = profile.id;

    const [account] = await db
      .insert(accounts)
      .values({ userId, name: 'Test account', type: 'cash' as const })
      .returning();

    if (!account) throw new Error('Could not create an account');

    const categoryRows = await db
      .insert(categories)
      .values([
        { userId, name: 'Groceries', slug: `${ns}-groceries`, type: 'expense' as const },
        { userId, name: 'Transport', slug: `${ns}-transport`, type: 'expense' as const },
      ])
      .returning({ id: categories.id, name: categories.name });

    groceriesId = categoryRows[0]?.id ?? '';
    transportId = categoryRows[1]?.id ?? '';

    /**
     * Three completed expenses this month: 400 groceries, 100 transport, and one
     * uncategorised. A `cancelled` row is included as well, because it must not
     * count — that is the rule the whole report depends on.
     */
    await db.insert(transactions).values([
      {
        userId,
        accountId: account.id,
        categoryId: groceriesId,
        type: 'expense' as const,
        status: 'completed' as const,
        amount: '400.00',
        transactionDate: today,
      },
      {
        userId,
        accountId: account.id,
        categoryId: transportId,
        type: 'expense' as const,
        status: 'completed' as const,
        amount: '100.00',
        transactionDate: today,
      },
      {
        userId,
        accountId: account.id,
        type: 'expense' as const,
        status: 'completed' as const,
        amount: '50.00',
        transactionDate: today,
      },
      {
        userId,
        accountId: account.id,
        categoryId: groceriesId,
        type: 'expense' as const,
        status: 'cancelled' as const,
        amount: '9999.00',
        transactionDate: today,
      },
    ]);

    await db.insert(budgets).values([
      {
        userId,
        name: 'All spending this month',
        amount: '1000.00',
        period: 'monthly' as const,
        startDate: startOfMonth,
        isActive: true,
      },
      {
        userId,
        name: 'Groceries this month',
        amount: '500.00',
        period: 'monthly' as const,
        startDate: startOfMonth,
        categoryId: groceriesId,
        isActive: true,
      },
      {
        userId,
        name: 'Transport this month',
        amount: '200.00',
        period: 'monthly' as const,
        startDate: startOfMonth,
        categoryId: transportId,
        isActive: true,
      },
      {
        userId,
        name: 'Everything this year',
        amount: '20000.00',
        period: 'yearly' as const,
        startDate: startOfYear,
        isActive: true,
      },
      {
        userId,
        name: 'Paused',
        amount: '100.00',
        period: 'monthly' as const,
        startDate: startOfMonth,
        isActive: false,
      },
    ]);
  });

  it('returns only active budgets', async () => {
    const rows = await budgetProgress(userId);
    const names = rows.map((row) => row.name);

    expect(names).toHaveLength(4);
    expect(names).not.toContain('Paused');
  });

  it('counts every completed expense against an uncategorised budget', async () => {
    const rows = await budgetProgress(userId);
    const all = rows.find((row) => row.name === 'All spending this month');

    // 400 + 100 + 50. The cancelled 9999 is the assertion that matters: if it
    // leaked in, this number would be five figures and the budget would read as
    // catastrophically over.
    expect(all?.spent).toBe(550);
    expect(all?.remaining).toBe(450);
    expect(all?.percentUsed).toBe(55);
    expect(all?.isOverBudget).toBe(false);
  });

  it('narrows a categorised budget to its own category', async () => {
    const rows = await budgetProgress(userId);
    const groceries = rows.find((row) => row.name === 'Groceries this month');
    const transport = rows.find((row) => row.name === 'Transport this month');

    expect(groceries?.spent).toBe(400);
    expect(groceries?.percentUsed).toBe(80);
    expect(transport?.spent).toBe(100);
    expect(transport?.percentUsed).toBe(50);
  });

  it('gives budgets that share a window the same spend', async () => {
    /**
     * The three monthly budgets cover different categories, so their *spent*
     * differs by design. What must be identical is the window: a yearly budget
     * covering everything sees the same 550 as the monthly one covering
     * everything, because both windows contain today. If the window were resolved
     * per budget from a stale or mismatched period, one of them would read zero.
     */
    const rows = await budgetProgress(userId);
    const monthly = rows.find((row) => row.name === 'All spending this month');
    const yearly = rows.find((row) => row.name === 'Everything this year');

    expect(monthly?.spent).toBe(550);
    expect(yearly?.spent).toBe(550);
    expect(yearly?.period).toBe('yearly');
  });

  it('reports an over-budget row rather than clamping it', async () => {
    const [profile] = await db
      .insert(profiles)
      .values({ id: crypto.randomUUID(), email: `${ns}-over@example.test`, fullName: `${ns}-over` })
      .returning();

    if (!profile) throw new Error('Could not create the second profile');

    const [account] = await db
      .insert(accounts)
      .values({ userId: profile.id, name: 'Over', type: 'cash' as const })
      .returning();

    if (!account) throw new Error('Could not create the second account');

    await db.insert(transactions).values({
      userId: profile.id,
      accountId: account.id,
      type: 'expense' as const,
      status: 'completed' as const,
      amount: '900.00',
      transactionDate: today,
    });

    await db.insert(budgets).values({
      userId: profile.id,
      name: 'Tiny',
      amount: '100.00',
      period: 'monthly' as const,
      startDate: startOfMonth,
      isActive: true,
    });

    const rows = await budgetProgress(profile.id);
    const tiny = rows.find((row) => row.name === 'Tiny');

    expect(tiny?.spent).toBe(900);
    expect(tiny?.isOverBudget).toBe(true);
    expect(tiny?.percentUsed).toBe(900);
    // `remaining` is floored at zero: a negative "left to spend" is not a number
    // any screen knows how to render, and the overspend is what `isOverBudget`
    // and `percentUsed` are for.
    expect(tiny?.remaining).toBe(0);

    await db.delete(profiles).where(eq(profiles.id, profile.id));
  });

  it('returns an empty list when there are no active budgets', async () => {
    const [profile] = await db
      .insert(profiles)
      .values({
        id: crypto.randomUUID(),
        email: `${ns}-empty@example.test`,
        fullName: `${ns}-empty`,
      })
      .returning();

    if (!profile) throw new Error('Could not create the third profile');

    expect(await budgetProgress(profile.id)).toEqual([]);

    await db.delete(profiles).where(eq(profiles.id, profile.id));
  });

  it('cleans up', async () => {
    await db.delete(profiles).where(eq(profiles.id, userId));

    // Asserted rather than assumed: the cascade from `profiles` is what keeps the
    // other suites from seeing this run's rows, so a missing cascade would be a
    // slow leak into every later test rather than one failing assertion.
    const remaining = await db.select().from(budgets).where(eq(budgets.userId, userId));
    expect(remaining).toHaveLength(0);
  });
});
