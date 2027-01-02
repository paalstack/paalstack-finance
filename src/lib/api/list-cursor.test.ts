// @vitest-environment node

import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';

import { db } from '@/lib/db';
import { accounts, categories, profiles } from '@/lib/db/schema';

import { type ListCursor, decodeListCursor, paginateList } from './pagination';
import { accountCursor, categoryCursor, listAccounts, listCategories } from './queries';

/**
 * Keyset paging for the bounded lists, against real rows.
 *
 * The thing worth proving is not "a cursor round-trips" — that is a pure function
 * and `pagination.test.ts` covers it. It is that the predicate agrees with the
 * `ORDER BY`. When those two drift, nothing errors: page two quietly repeats a row
 * and skips another, which is the exact failure offset paging had and the reason
 * this exists.
 *
 * This suite has already earned its keep once. The generated row comparison for
 * categories was built from `cursor.s` alone, so it had three columns on the left
 * and two values on the right; Postgres rejected it with "unequal number of
 * entries in row expressions", which meant a 500 on every page after the first.
 * A pure-function test of the cursor encoder could not have seen that.
 *
 * Accounts are the other case that shaped the design. They sort
 * `is_default desc, name asc`, so a single row comparison cannot express the
 * predicate — a row comparison has one direction for every column — and the
 * descending first key is written out by hand.
 *
 * `RATE_LIMIT_TEST_DATABASE_URL` is reused rather than introducing a second
 * variable: it is already the disposable database with the full schema applied,
 * and a test pointing somewhere real is the thing that variable exists to prevent.
 * Skipped without it, like the limiter suites.
 */
const url = process.env.RATE_LIMIT_TEST_DATABASE_URL;

/** Rows created by this run, so a shared database does not accumulate them. */
const ns = `t-${process.pid}-${Date.now().toString(36)}`;

/**
 * Walks a list to the end, two rows per page, and returns every id in order.
 *
 * A cursor that does not advance would loop forever, so the page count is capped
 * and the cap is an assertion rather than a silent break: a `while (true)` that
 * quietly gives up after N iterations reports success for a broken cursor.
 */
const walk = async <T extends { id: string }>(
  fetchPage: (cursor: ListCursor | null) => Promise<T[]>,
  toCursor: (row: T) => ListCursor,
  pageSize: number,
  maxPages: number
): Promise<{ ids: string[]; pages: number }> => {
  const ids: string[] = [];
  let cursor: ListCursor | null = null;
  let pages = 0;

  for (;;) {
    const rows = await fetchPage(cursor);
    const page = paginateList(rows, pageSize, toCursor);
    ids.push(...page.items.map((row) => row.id));
    pages += 1;

    if (!page.nextCursor) return { ids, pages };
    if (pages >= maxPages) return { ids, pages };

    cursor = decodeListCursor(page.nextCursor);
  }
};

describe.skipIf(!url)('keyset pagination for the bounded lists', () => {
  let userId = '';
  const accountIds: string[] = [];

  beforeAll(async () => {
    const [profile] = await db
      .insert(profiles)
      .values({ id: crypto.randomUUID(), email: `${ns}@example.test`, fullName: ns })
      .returning();

    if (!profile) throw new Error('Could not create a profile to own the test rows');
    userId = profile.id;

    /**
     * The default account sorts first, the rest sort by name, and two rows share
     * the name `Beta` on purpose: identical names are exactly the case a cursor
     * without its `id` tiebreaker repeats or skips.
     */
    const rows = await db
      .insert(accounts)
      .values([
        { userId, name: 'Zeta', type: 'cash' as const, isDefault: true },
        { userId, name: 'Alpha', type: 'cash' as const },
        { userId, name: 'Beta', type: 'cash' as const },
        { userId, name: 'Beta', type: 'cash' as const },
        { userId, name: 'Gamma', type: 'cash' as const },
      ])
      .returning({ id: accounts.id });

    accountIds.push(...rows.map((row) => row.id));
  });

  it('pages accounts without repeating or skipping a row', async () => {
    const { ids, pages } = await walk(
      (cursor) => listAccounts(userId, null, { limit: 3, cursor }),
      accountCursor,
      2,
      10
    );

    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5);
    expect([...ids].sort()).toEqual([...accountIds].sort());
    expect(pages).toBe(3);
  });

  it('puts the default account first, and the rest in name order', async () => {
    const rows = await listAccounts(userId, null, { limit: 10 });
    const ordered = rows.map((row) => row.name);

    expect(ordered[0]).toBe('Zeta');
    // Alpha, Beta, Beta, Gamma: the two Betas in either order, both before Gamma.
    expect(ordered.slice(1, 3)).toEqual(['Alpha', 'Beta']);
    expect(ordered[3]).toBe('Beta');
    expect(ordered[4]).toBe('Gamma');
  });

  it('seeks past the cursor rather than restarting the list', async () => {
    const first = await listAccounts(userId, null, { limit: 3 });
    const page = paginateList(first, 2, accountCursor);

    expect(page.nextCursor).not.toBeNull();
    if (!page.nextCursor) throw new Error('Expected a second page');

    const second = await listAccounts(userId, null, {
      limit: 3,
      cursor: decodeListCursor(page.nextCursor),
    });

    const firstIds = new Set(page.items.map((row) => row.id));
    expect(second.filter((row) => firstIds.has(row.id))).toHaveLength(0);
  });

  it('pages categories that share a sort order', async () => {
    /**
     * The rows are created here rather than relying on the seed. A test that needs
     * the seed to have run passes on the developer's machine and fails on a fresh
     * database, which is the shape of failure that teaches nothing. Two categories
     * share `sortOrder: 10`, which is the real case — the seeded set has duplicates
     * too, and that is why the cursor carries `name` and not only the order.
     */
    await db.insert(categories).values([
      {
        userId,
        name: 'Groceries',
        slug: `${ns}-groceries`,
        type: 'expense' as const,
        sortOrder: 10,
      },
      {
        userId,
        name: 'Transport',
        slug: `${ns}-transport`,
        type: 'expense' as const,
        sortOrder: 10,
      },
      { userId, name: 'Rent', slug: `${ns}-rent`, type: 'expense' as const, sortOrder: 20 },
      { userId, name: 'Salary', slug: `${ns}-salary`, type: 'income' as const, sortOrder: 5 },
    ]);

    const { ids, pages } = await walk(
      (cursor) => listCategories(userId, { limit: 3, cursor }),
      categoryCursor,
      2,
      100
    );

    expect(ids.length).toBeGreaterThanOrEqual(4);
    expect(new Set(ids).size).toBe(ids.length);
    // Terminated on its own rather than hitting the cap: a cursor that cannot
    // advance past the shared sort order would stop at the limit with duplicates.
    expect(pages).toBeLessThan(100);
  });

  it('rejects a transaction cursor fed to the account list', async () => {
    // The two cursor shapes are deliberately incompatible: `{d,t,i}` has no `s`,
    // so an accounts page built with a transactions cursor is a 422 rather than an
    // empty page a client would read as "no more accounts".
    const transactionCursor = Buffer.from(
      JSON.stringify({ d: '2026-12-30', t: '2026-12-30T10:00:00.000Z', i: crypto.randomUUID() })
    ).toString('base64url');

    expect(() => decodeListCursor(transactionCursor)).toThrow(/Invalid cursor/);
  });

  it('keeps a second user out of the first user’s pages', async () => {
    const [other] = await db
      .insert(profiles)
      .values({
        id: crypto.randomUUID(),
        email: `${ns}-other@example.test`,
        fullName: `${ns}-other`,
      })
      .returning();

    if (!other) throw new Error('Could not create the second profile');

    expect(await listAccounts(other.id, null, { limit: 10 })).toHaveLength(0);

    await db.delete(profiles).where(eq(profiles.id, other.id));
  });

  it('cleans up its own rows', async () => {
    // Deleting the profile cascades the accounts and categories, which is why
    // nothing above needs a teardown hook per test.
    await db.delete(profiles).where(eq(profiles.id, userId));

    const remaining = await db.select().from(accounts).where(eq(accounts.userId, userId));
    expect(remaining).toHaveLength(0);
  });
});
