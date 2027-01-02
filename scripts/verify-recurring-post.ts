/**
 * Proves the recurring poster against a real Postgres.
 *
 *   DATABASE_URL=postgres://postgres:test@localhost:55433/finance \
 *     pnpm tsx --env-file=.env.local scripts/verify-recurring-post.ts
 *
 * Unit tests cover the date arithmetic. They cannot cover the part that matters
 * more: whether posting twice writes twice, whether the balance moves by the right
 * amount, and whether a reminder-only schedule stays unwritten. Those are claims
 * about SQL and transactions, and a mock would only prove the mock.
 *
 * Refuses to run against anything that is not a local database. This script
 * inserts users and moves balances, so pointing it at production by accident has
 * to be impossible rather than unlikely.
 */
import { eq } from 'drizzle-orm';

import { db } from '../src/lib/db';
import {
  accounts,
  notifications,
  profiles,
  recurringTransactions,
  transactions,
} from '../src/lib/db/schema';
import { postDueRecurringTransactions } from '../src/lib/recurring/post-due';

const url = process.env.DATABASE_URL ?? '';
if (!/^postgres(ql)?:\/\/[^@]*@(localhost|127\.0\.0\.1):55433\//.test(url)) {
  console.error(
    `Refusing to run: DATABASE_URL must point at localhost:55433 (the disposable test database).\nGot: ${url.replace(/:[^:@/]+@/, ':***@')}`
  );
  process.exit(2);
}

let passed = 0;
let failed = 0;

const check = (label: string, ok: boolean, detail = ''): void => {
  if (ok) {
    passed += 1;
    console.log(`  ok    ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${label}${detail ? ` -- ${detail}` : ''}`);
  }
};

const ids = {
  user: '11111111-1111-4111-8111-111111111111',
  account: '22222222-2222-4222-8222-222222222222',
  archivedAccount: '33333333-3333-4333-8333-333333333333',
  dueMonthly: '44444444-4444-4444-8444-444444444444',
  behindDaily: '55555555-5555-4555-8555-555555555555',
  reminderOnly: '66666666-6666-4666-8666-666666666666',
  archivedAccountSchedule: '77777777-7777-4777-8777-777777777777',
  futureSchedule: '88888888-8888-4888-8888-888888888888',
} as const;

const TODAY = '2027-01-02';

const reset = async () => {
  await db.delete(notifications).where(eq(notifications.userId, ids.user));
  await db.delete(transactions).where(eq(transactions.userId, ids.user));
  await db.delete(recurringTransactions).where(eq(recurringTransactions.userId, ids.user));
  await db.delete(accounts).where(eq(accounts.userId, ids.user));
  await db.delete(profiles).where(eq(profiles.id, ids.user));
};

const seed = async () => {
  await db.insert(profiles).values({
    id: ids.user,
    email: 'recurring-verify@paalstack.test',
    fullName: 'Recurring Verify',
    currency: 'INR',
  });

  await db.insert(accounts).values([
    {
      id: ids.account,
      userId: ids.user,
      name: 'Test Savings',
      type: 'savings',
      balance: '10000.00',
      currency: 'INR',
    },
    {
      id: ids.archivedAccount,
      userId: ids.user,
      name: 'Old Account',
      type: 'savings',
      balance: '500.00',
      currency: 'INR',
      isArchived: true,
    },
  ]);

  await db.insert(recurringTransactions).values([
    {
      id: ids.dueMonthly,
      userId: ids.user,
      accountId: ids.account,
      type: 'expense',
      amount: '500.00',
      currency: 'INR',
      frequency: 'monthly',
      startDate: '2026-12-02',
      nextRunDate: '2027-01-02',
      autoPost: true,
      notes: 'Rent',
    },
    {
      id: ids.behindDaily,
      userId: ids.user,
      accountId: ids.account,
      type: 'expense',
      amount: '10.00',
      currency: 'INR',
      frequency: 'daily',
      startDate: '2026-12-30',
      nextRunDate: '2026-12-30',
      autoPost: true,
      notes: 'Milk',
    },
    {
      id: ids.reminderOnly,
      userId: ids.user,
      accountId: ids.account,
      type: 'expense',
      amount: '2000.00',
      currency: 'INR',
      frequency: 'monthly',
      startDate: '2026-12-02',
      nextRunDate: '2027-01-02',
      autoPost: false,
      notes: 'Insurance',
    },
    {
      id: ids.archivedAccountSchedule,
      userId: ids.user,
      accountId: ids.archivedAccount,
      type: 'expense',
      amount: '300.00',
      currency: 'INR',
      frequency: 'monthly',
      startDate: '2026-12-02',
      nextRunDate: '2027-01-02',
      autoPost: true,
      notes: 'Subscription on a dead account',
    },
    {
      id: ids.futureSchedule,
      userId: ids.user,
      accountId: ids.account,
      type: 'expense',
      amount: '99.00',
      currency: 'INR',
      frequency: 'monthly',
      startDate: '2027-03-01',
      nextRunDate: '2027-03-01',
      autoPost: true,
      notes: 'Not due yet',
    },
  ]);
};

const balanceOf = async (accountId: string): Promise<number> => {
  const [row] = await db.select().from(accounts).where(eq(accounts.id, accountId));
  return Number(row?.balance ?? NaN);
};

const scheduleOf = async (id: string) => {
  const [row] = await db
    .select()
    .from(recurringTransactions)
    .where(eq(recurringTransactions.id, id));
  return row;
};

const main = async () => {
  console.log('\nseeding');
  await reset();
  await seed();

  console.log('\nrun 1: posts what is due');
  const first = await postDueRecurringTransactions({ today: TODAY });

  check(
    'considered only the four schedules that are due',
    first.considered === 4,
    `got ${first.considered}`
  );
  check('no schedule failed outright', first.failures.length === 0, JSON.stringify(first.failures));

  const monthly = first.results.find((r) => r.recurringId === ids.dueMonthly);
  check(
    'the monthly schedule posted one period',
    monthly?.posted.length === 1,
    JSON.stringify(monthly)
  );
  check('it advanced a month', monthly?.nextRunDate === '2027-02-02', String(monthly?.nextRunDate));

  const daily = first.results.find((r) => r.recurringId === ids.behindDaily);
  check(
    'the daily schedule caught up all four owed days',
    daily?.posted.length === 4,
    JSON.stringify(daily?.posted.map((p) => p.date))
  );
  check('it advanced to tomorrow', daily?.nextRunDate === '2027-01-03', String(daily?.nextRunDate));

  const reminder = first.results.find((r) => r.recurringId === ids.reminderOnly);
  check('the reminder-only schedule wrote nothing', reminder?.posted.length === 0);
  check(
    'and was not advanced, so the period stays owed',
    reminder?.nextRunDate === '2027-01-02',
    String(reminder?.nextRunDate)
  );

  const dead = first.results.find((r) => r.recurringId === ids.archivedAccountSchedule);
  check('the archived-account schedule wrote nothing', dead?.posted.length === 0);
  check('and recorded why', dead?.skipped[0]?.reason === 'error', JSON.stringify(dead?.skipped));
  check(
    'and did not advance past the failed period',
    dead?.nextRunDate === '2027-01-02',
    String(dead?.nextRunDate)
  );

  const future = first.results.find((r) => r.recurringId === ids.futureSchedule);
  check('a schedule that is not due is not touched', future === undefined);

  const balanceAfter = await balanceOf(ids.account);
  // 10000 - 500 (rent) - 4 * 10 (milk) = 9460
  check(
    'the balance moved by exactly the posted amounts',
    balanceAfter === 9460,
    `balance ${balanceAfter}`
  );

  const txns = await db.select().from(transactions).where(eq(transactions.userId, ids.user));
  check('five transactions exist', txns.length === 5, `got ${txns.length}`);
  check(
    'every posted transaction is marked recurring',
    txns.every((t) => t.isRecurring)
  );
  check(
    'every posted transaction names its schedule',
    txns.every((t) => t.recurringId !== null)
  );
  check(
    'the milk rows carry their own dates',
    txns
      .filter((t) => t.recurringId === ids.behindDaily)
      .map((t) => t.transactionDate)
      .sort()
      .join(',') === '2026-12-30,2026-12-31,2027-01-01,2027-01-02',
    txns
      .filter((t) => t.recurringId === ids.behindDaily)
      .map((t) => t.transactionDate)
      .join(',')
  );

  const notes = await db.select().from(notifications).where(eq(notifications.userId, ids.user));
  check(
    'the reminder-only schedule produced one notification',
    notes.length === 1,
    `got ${notes.length}`
  );

  console.log('\nrun 1b: a second run the same day must not re-notify');
  await postDueRecurringTransactions({ today: TODAY });
  check(
    'still exactly one reminder notification',
    (await db.select().from(notifications).where(eq(notifications.userId, ids.user))).length === 1
  );

  console.log('\nrun 2: the same day, again');
  const second = await postDueRecurringTransactions({ today: TODAY });
  const secondMonthly = second.results.find((r) => r.recurringId === ids.dueMonthly);

  check('the already-posted monthly schedule is not due again', secondMonthly === undefined);
  check(
    'no new transactions were written',
    (await db.select().from(transactions).where(eq(transactions.userId, ids.user))).length === 5
  );
  check('the balance did not move again', (await balanceOf(ids.account)) === 9460);

  console.log('\nrun 3: a replay of the same period cannot double-post');
  // Rewind the monthly schedule to the period it already consumed, then run. The
  // idempotency key is derived from (schedule, period), so this must replay.
  await db
    .update(recurringTransactions)
    .set({ nextRunDate: '2027-01-02' })
    .where(eq(recurringTransactions.id, ids.dueMonthly));

  const third = await postDueRecurringTransactions({ today: TODAY });
  const replay = third.results.find((r) => r.recurringId === ids.dueMonthly);
  check(
    'the rewound period was reported as a replay',
    replay?.posted[0]?.replayed === true,
    JSON.stringify(replay?.posted)
  );
  check(
    'the balance still did not move',
    (await balanceOf(ids.account)) === 9460,
    `balance ${await balanceOf(ids.account)}`
  );
  check(
    'still five transactions',
    (await db.select().from(transactions).where(eq(transactions.userId, ids.user))).length === 5
  );

  console.log('\nrun 4: an end date closes the schedule');
  await db
    .update(recurringTransactions)
    .set({ nextRunDate: '2027-01-02', endDate: '2027-01-02', frequency: 'daily' })
    .where(eq(recurringTransactions.id, ids.futureSchedule));

  await postDueRecurringTransactions({ today: TODAY });
  const ended = await scheduleOf(ids.futureSchedule);
  check(
    'a schedule past its end date is deactivated',
    ended?.isActive === false,
    `isActive ${ended?.isActive}`
  );

  console.log(`\n${passed} passed, ${failed} failed`);
  await reset();

  /**
   * Exit explicitly rather than setting `exitCode`.
   *
   * The `postgres` client holds an open socket, so the event loop never drains on
   * its own and the script sits there after printing its result. A verify script
   * that never returns looks like a hang, and a hang gets killed by a timeout and
   * reported as a failure it is not.
   */
  process.exit(failed === 0 ? 0 : 1);
};

main().catch(async (error) => {
  console.error('verify failed:', error);
  await reset().catch(() => {});
  process.exit(1);
});
