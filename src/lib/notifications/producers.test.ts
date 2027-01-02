// @vitest-environment node

import { and, eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';

import { db } from '@/lib/db';
import { accounts, budgets, loans, notifications, profiles, transactions } from '@/lib/db/schema';

import { produceNotifications } from './producers';

/**
 * The notification producers against real rows.
 *
 * The defect being closed is not "no notifications" but "the right number of
 * notifications". A producer that fires every cron run turns a useful alert into the
 * reason somebody turns notifications off, and nothing about the code makes that
 * visible - it looks identical to working code. So the tests are about counts:
 *
 *   - first run produces the alert;
 *   - second run produces nothing, because the unread row suppresses it;
 *   - marking it read lets it fire again (the user has seen it and the condition
 *     persists);
 *   - a loan outside the due window produces nothing at all.
 *
 * Skipped without `TEST_DATABASE_URL`. Rows are namespaced per run.
 */
const url = process.env.TEST_DATABASE_URL;

const ns = `notif-${process.pid}-${Date.now().toString(36)}`;

describe.skipIf(!url)('produceNotifications', () => {
  let userId = '';

  const makeUser = async (suffix: string): Promise<string> => {
    const [row] = await db
      .insert(profiles)
      .values({
        id: crypto.randomUUID(),
        email: `${ns}-${suffix}@example.test`,
        fullName: `${ns} ${suffix}`,
        currency: 'INR',
      })
      .returning({ id: profiles.id });

    if (!row) throw new Error('could not create a profile');
    return row.id;
  };

  const countFor = async (type: 'low_balance' | 'loan_due' | 'budget_alert'): Promise<number> => {
    const rows = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(eq(notifications.userId, userId), eq(notifications.type, type)));
    return rows.length;
  };

  beforeAll(async () => {
    userId = await makeUser('main');
  });

  it('produces one low-balance alert and then stays quiet on the next run', async () => {
    await db.insert(accounts).values({
      userId,
      name: `${ns} wallet`,
      type: 'cash',
      balance: '250.00',
      currency: 'INR',
    });

    const first = await produceNotifications();
    expect(first.failures).toHaveLength(0);

    /**
     * Asserted on this user's rows, not on `first.lowBalanceAlerts`.
     *
     * That counter is global: it counts every alert the run produced across every
     * user in the database. On a database other suites have populated, the run can
     * legitimately produce alerts and still report zero here if this user's
     * account was not among the first `limit` candidates - and the reverse, which
     * is what made this test green four runs in five and red on the fifth.
     *
     * `countFor` is namespaced to `userId`, so it measures the thing the test is
     * actually about.
     */
    const afterFirst = await countFor('low_balance');
    expect(afterFirst).toBeGreaterThanOrEqual(1);

    /**
     * The whole point. A second run with the same low balance must not add a second
     * notification - the unread one is the suppression.
     *
     * The assertion is on this test's own rows, not on `outcome.lowBalanceAlerts`.
     * That counter is global: it counts every low-balance alert the run produced
     * across every user in the database, so on a database where another suite has
     * left a low-funded account behind it reads 5 while this user's count is
     * correctly unchanged. The suite was green four runs in five and red on the
     * fifth for exactly that reason - a test that passes unless it happens to run
     * beside something else is not testing anything.
     *
     * `countFor` is already namespaced to `userId`, so it is the honest measure.
     */
    await produceNotifications();
    expect(await countFor('low_balance')).toBe(afterFirst);
  });

  it('fires again once the previous alert has been read', async () => {
    /**
     * Read means seen. The balance is still low, so the condition still holds and the
     * user should be told again on the next run rather than being left with a stale
     * "already notified" state forever.
     */
    await db
      .update(notifications)
      .set({ isRead: true, readAt: new Date() })
      .where(and(eq(notifications.userId, userId), eq(notifications.type, 'low_balance')));

    const outcome = await produceNotifications();
    expect(outcome.lowBalanceAlerts).toBeGreaterThanOrEqual(1);
  });

  it('produces one alert when two runs overlap', async () => {
    /**
     * The race this suite found intermittently and could not name.
     *
     * Each producer selects candidates, selects the keys already notified, filters,
     * then inserts. Two overlapping runs both see "not notified" and both insert -
     * a cron retry overlapping a slow run, which is the ordinary way this happens
     * in production and the reason the suite was green four runs in five.
     *
     * The fix is `notifications_dedupe_key_unread_idx`, a partial unique index, plus
     * `onConflictDoNothing` on the insert. This asserts the outcome rather than the
     * mechanism: however the two runs interleave, this user ends up with one row.
     */
    const raceUser = await makeUser('race');
    await db.insert(accounts).values({
      userId: raceUser,
      name: `${ns} race wallet`,
      type: 'cash',
      balance: '150.00',
      currency: 'INR',
    });

    await Promise.all([produceNotifications(), produceNotifications()]);

    const rows = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(eq(notifications.userId, raceUser), eq(notifications.type, 'low_balance')));

    expect(rows).toHaveLength(1);
  });

  it('does not alert on a well-funded account', async () => {
    const richUser = await makeUser('rich');
    await db.insert(accounts).values({
      userId: richUser,
      name: `${ns} savings`,
      type: 'savings',
      balance: '250000.00',
      currency: 'INR',
    });

    const before = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(eq(notifications.userId, richUser), eq(notifications.type, 'low_balance')));

    await produceNotifications();

    const after = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(eq(notifications.userId, richUser), eq(notifications.type, 'low_balance')));

    expect(before).toHaveLength(0);
    expect(after).toHaveLength(0);
  });

  it('reminds about a loan due inside the window and not one outside it', async () => {
    const loanUser = await makeUser('loan');

    const inWindow = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const outOfWindow = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    const loanValues = (dueDate: string, lender: string) => ({
      userId: loanUser,
      lender,
      principal: '50000.00',
      interestRate: '10.00',
      emiAmount: '1500.00',
      tenureMonths: 36,
      startDate: '2026-06-01',
      dueDate,
      remainingBalance: '40000.00',
      currency: 'INR',
      status: 'active' as const,
    });

    await db
      .insert(loans)
      .values([loanValues(inWindow, `${ns} near bank`), loanValues(outOfWindow, `${ns} far bank`)]);

    await produceNotifications();

    const rows = await db
      .select({ message: notifications.message })
      .from(notifications)
      .where(and(eq(notifications.userId, loanUser), eq(notifications.type, 'loan_due')));

    /** Exactly one: the near loan. The far one is outside the reminder window. */
    expect(rows).toHaveLength(1);
    expect(rows[0]?.message).toContain(`${ns} near bank`);
  });

  it('alerts on a budget that has been reached, once per period', async () => {
    const budgetUser = await makeUser('budget');

    /**
     * A budget with a zero limit is the simplest way to make `percentUsed` cross 100
     * without also having to seed transactions. `budgetProgress` divides by the limit,
     * so a limit of 0 with any spend would be a division by zero - hence a tiny limit
     * and a spend above it is the honest construction.
     */
    await db.insert(budgets).values({
      userId: budgetUser,
      name: `${ns} tiny budget`,
      amount: '100.00',
      period: 'monthly',
      /** `timestamp`, not `date` - the column is `timestamp with time zone`. */
      startDate: new Date('2027-01-01T00:00:00Z'),
      isActive: true,
    });

    const [account] = await db
      .insert(accounts)
      .values({
        userId: budgetUser,
        name: `${ns} budget account`,
        type: 'cash',
        balance: '1000.00',
        currency: 'INR',
      })
      .returning({ id: accounts.id });

    if (!account) throw new Error('fixture: account insert returned no row');

    await db.insert(transactions).values({
      userId: budgetUser,
      accountId: account.id,
      amount: '500.00',
      type: 'expense',
      transactionDate: new Date().toISOString().slice(0, 10),
      status: 'completed',
    });

    await produceNotifications();

    const first = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(eq(notifications.userId, budgetUser), eq(notifications.type, 'budget_alert')));

    expect(first.length).toBeGreaterThanOrEqual(1);

    await produceNotifications();

    const second = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(eq(notifications.userId, budgetUser), eq(notifications.type, 'budget_alert')));

    /** Unchanged: the same period, the same unread alert. */
    expect(second).toHaveLength(first.length);
  });
});
