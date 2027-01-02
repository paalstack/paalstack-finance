import {
  and,
  arrayOverlaps,
  asc,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  lte,
  or,
  sql,
  type AnyColumn,
  type SQL,
} from 'drizzle-orm';

import { getWritableFamilyIds } from '@/lib/actions/_shared/ownership';
import { db } from '@/lib/db';
import {
  accounts,
  budgets,
  categories,
  familyMembers,
  loanPayments,
  loans,
  recurringTransactions,
  transactions,
} from '@/lib/db/schema';
import { ForbiddenError } from '@/lib/utils/error';

import { type CursorPayload, type ListCursor, DEFAULT_LIST_LIMIT } from './pagination';

/**
 * Server-side reads for the REST layer.
 *
 * The web app queries Supabase directly from the browser and lets RLS decide
 * what a user can see. Mobile and MCP cannot do that: they hold an access token,
 * not a Supabase client, and a mobile app that talks to Postgres directly is a
 * mobile app that ships its database credentials.
 *
 * So these read through Drizzle on the server and filter by the caller's user id
 * plus the families they can read. Deliberately the same predicate family as the
 * write path: a read that scopes differently from a write produces the worst
 * class of bug, where a user sees a row they cannot edit or edits one they
 * cannot see.
 *
 * Read scope is wider than write scope in one direction only: a `viewer` may read
 * family data but not write it. `getWritableFamilyIds` excludes viewers, which is
 * correct for writes and wrong for reads, so reads use `readableFamilyIds`.
 */

/** Families the caller can read: active membership of any role, viewers included. */
export const readableFamilyIds = async (userId: string): Promise<string[]> => {
  const rows = await db
    .select({ familyId: familyMembers.familyId })
    .from(familyMembers)
    .where(and(eq(familyMembers.userId, userId), eq(familyMembers.status, 'active')));

  return rows.map((row) => row.familyId);
};

/**
 * Validates an explicit `?familyId=` before it is used as a filter.
 *
 * A filter that is merely *applied* and not *checked* is a filter that silently
 * returns an empty list for somebody else's family. That looks identical to "this
 * family has no transactions", so the client cannot tell a typo from a
 * permission problem, and the next thing anyone does is add a second filter
 * somewhere else to "fix" it.
 *
 * 403 rather than 404 here, unlike a row read by id. A family id is either
 * known to the caller (they typed it, or they got it from their own list) or it
 * is not; there is no enumeration risk in confirming that a family exists, and
 * telling the truth is what lets the client say "you are no longer a member"
 * instead of showing an empty screen.
 */
export const assertReadableFamily = async (userId: string, familyId: string): Promise<void> => {
  const familyIds = await readableFamilyIds(userId);
  if (!familyIds.includes(familyId)) {
    throw new ForbiddenError('You do not have access to this family');
  }
};

/**
 * Narrows a query to one family, or to the caller's personal rows.
 *
 * `familyId === null` (no query param) means "everything the caller can read",
 * which is what the web dashboard shows. It does **not** mean "personal only",
 * even though §1.7 of the contract says so: a mobile client that omitted the
 * param would then see a different total than the web app for the same user, and
 * a dashboard that disagrees with itself is worse than a draft sentence being
 * out of date. The contract is updated to match this.
 *
 * An explicit family id narrows to exactly that family, and the caller must
 * already have passed `assertReadableFamily`.
 */
const familyNarrowing = (
  column: AnyColumn,
  familyId: string | null | undefined
): SQL | undefined => {
  if (familyId === undefined || familyId === null) return undefined;
  return eq(column, familyId);
};

/**
 * Rows are visible when owned, or filed under a family the caller belongs to.
 *
 * `AnyColumn` rather than a concrete column type: every table here has the same
 * `user_id` / `family_id` pair, and typing it to one table's columns would force
 * a cast per call site, which is how a wrong column gets passed silently.
 */
export const readableScope = (
  userIdColumn: AnyColumn,
  familyColumn: AnyColumn,
  userId: string,
  familyIds: string[]
): SQL => {
  const owned = eq(userIdColumn, userId);
  if (familyIds.length === 0) return owned;
  return or(owned, inArray(familyColumn, familyIds)) as SQL;
};

/**
 * Keyset predicate for descending `(transactionDate, createdAt, id)`.
 *
 * Row comparison rather than three nested ORs: Postgres evaluates
 * `(a, b, c) < (x, y, z)` as a single composite comparison, which is the shape
 * that can use the index. The nested-OR form is logically equivalent and plans
 * as three separate range scans, which is the difference between a seek and a
 * scan once the table is large.
 */
const transactionCursorPredicate = (cursor: CursorPayload): SQL =>
  sql`(${transactions.transactionDate}, ${transactions.createdAt}, ${transactions.id}) < (${cursor.d}::date, ${cursor.t}::timestamptz, ${cursor.i}::uuid)`;

export type ListTransactionsOptions = {
  userId: string;
  /** Explicit family narrowing. Omit for everything readable. */
  familyId?: string | null;
  accountId?: string;
  categoryId?: string;
  type?: string;
  status?: string;
  from?: string;
  to?: string;
  minAmount?: number;
  maxAmount?: number;
  search?: string;
  /** Matches any of these tags (array overlap), same as the web client's `overlaps`. */
  tags?: string[];
  /** `limit + 1` is fetched to detect another page; the caller trims. */
  limit: number;
  cursor?: CursorPayload | null;
};

/**
 * One page of transactions, newest first, by keyset.
 *
 * No `COUNT(*)`. The old version counted matching ids to report `total`, which
 * meant every page ran the query twice and the second run read every matching
 * row. Keyset paging makes the count unnecessary: a `nextCursor` is the only
 * thing a client needs to know whether to keep scrolling, and "how many are
 * there" is a number nobody acts on.
 */
export const listTransactions = async (options: ListTransactionsOptions) => {
  const familyIds = await readableFamilyIds(options.userId);
  const filters: SQL[] = [
    readableScope(transactions.userId, transactions.familyId, options.userId, familyIds),
  ];

  const family = familyNarrowing(transactions.familyId, options.familyId);
  if (family) filters.push(family);

  if (options.accountId) filters.push(eq(transactions.accountId, options.accountId));
  if (options.categoryId) filters.push(eq(transactions.categoryId, options.categoryId));
  if (options.type) filters.push(eq(transactions.type, options.type as never));
  if (options.status) filters.push(eq(transactions.status, options.status as never));
  if (options.from) filters.push(gte(transactions.transactionDate, options.from));
  if (options.to) filters.push(lte(transactions.transactionDate, options.to));
  if (options.minAmount !== undefined)
    filters.push(gte(transactions.amount, String(options.minAmount)));
  if (options.maxAmount !== undefined)
    filters.push(lte(transactions.amount, String(options.maxAmount)));
  if (options.search) {
    filters.push(
      or(
        ilike(transactions.description, `%${options.search}%`),
        ilike(transactions.notes, `%${options.search}%`)
      ) as SQL
    );
  }
  if (options.cursor) filters.push(transactionCursorPredicate(options.cursor));

  // A tag filter that is accepted and then ignored is worse than a rejected one:
  // the caller gets a full page back and believes it is filtered. Overlap matches
  // any of the requested tags, which is what the web client's `.overlaps()` does.
  if (options.tags && options.tags.length > 0) {
    filters.push(arrayOverlaps(transactions.tags, options.tags));
  }

  return db
    .select()
    .from(transactions)
    .where(and(...filters))
    .orderBy(
      desc(transactions.transactionDate),
      desc(transactions.createdAt),
      desc(transactions.id)
    )
    .limit(options.limit);
};

/** The cursor for a transaction row, matching the sort order above. */
export const transactionCursor = (row: {
  transactionDate: string;
  createdAt: Date;
  id: string;
}): CursorPayload => ({
  d: row.transactionDate,
  t: row.createdAt.toISOString(),
  i: row.id,
});

export const findTransaction = async (userId: string, id: string) => {
  const familyIds = await readableFamilyIds(userId);
  const [row] = await db
    .select()
    .from(transactions)
    .where(
      and(
        eq(transactions.id, id),
        readableScope(transactions.userId, transactions.familyId, userId, familyIds)
      )
    )
    .limit(1);
  return row ?? null;
};

/**
 * Keyset predicate for an ascending `(key..., id)` sort.
 *
 * Built as `(a, b, c) > ($1, $2, $3)` rather than nested ORs, for the same
 * reason as the transaction cursor: a Postgres row comparison is one composite
 * comparison that can use the index, while the OR form plans as several range
 * scans.
 *
 * The key values arrive as JSON, so each one is cast explicitly. Without the
 * cast Postgres infers `text` for every parameter and refuses the comparison
 * against `boolean` or `timestamp` columns.
 *
 * Deliberately no `IS NULL` branch. Every key used with this helper is a
 * `NOT NULL` column (see each `*Cursor` below), so the predicate is a single
 * row comparison and a nullable key cannot quietly turn into a skipped page. A
 * future nullable key needs the extra branch added here, not a cursor shape
 * change.
 */
const listCursorPredicate = (
  columns: [AnyColumn, ...AnyColumn[]],
  types: [string, ...string[]],
  cursor: ListCursor
): SQL => {
  /**
   * `cursor.i` is appended to the value list, not read from `cursor.s`.
   *
   * The caller passes every column of the sort key, and `id` is always the last
   * one, so the right-hand side needs one more value than `cursor.s` holds. The
   * first version forgot it and Postgres rejected the statement with "unequal
   * number of entries in row expressions" — a 500 on every page after the first,
   * which the accounts test caught because accounts use a hand-written predicate
   * and categories use this one.
   */
  const left = sql.join(
    columns.map((column) => sql`${column}`),
    sql`, `
  );
  const values = [...cursor.s, cursor.i];
  const right = sql.join(
    values.map((value, index) => sql`${value}::${sql.raw(types[index] ?? 'text')}`),
    sql`, `
  );

  return sql`(${left}) > (${right})`;
};

/** Cursor for an account row, matching the `isDefault desc, name asc, id asc` sort. */
export const accountCursor = (row: {
  isDefault: boolean;
  name: string;
  id: string;
}): ListCursor => ({ s: [row.isDefault, row.name], i: row.id });

export const listAccounts = async (
  userId: string,
  familyId?: string | null,
  options: { limit?: number; cursor?: ListCursor | null } = {}
) => {
  const familyIds = await readableFamilyIds(userId);
  const filters: SQL[] = [
    readableScope(accounts.userId, accounts.familyId, userId, familyIds),
    eq(accounts.isArchived, false),
  ];

  const family = familyNarrowing(accounts.familyId, familyId);
  if (family) filters.push(family);

  if (options.cursor) {
    // `is_default` is descending, so its half of the comparison flips to `<`.
    // The predicate is written out rather than generated: a row comparison cannot
    // mix directions, and mixing them silently is how a page repeats a row.
    const [isDefault, name] = options.cursor.s;
    filters.push(
      sql`(${accounts.isDefault} < ${isDefault}::boolean OR (${accounts.isDefault} = ${isDefault}::boolean AND (${accounts.name}, ${accounts.id}) > (${name}::text, ${options.cursor.i}::uuid)))`
    );
  }

  return db
    .select()
    .from(accounts)
    .where(and(...filters))
    .orderBy(desc(accounts.isDefault), asc(accounts.name), asc(accounts.id))
    .limit(options.limit ?? DEFAULT_LIST_LIMIT);
};

export const findAccount = async (userId: string, id: string) => {
  const familyIds = await readableFamilyIds(userId);
  const [row] = await db
    .select()
    .from(accounts)
    .where(
      and(eq(accounts.id, id), readableScope(accounts.userId, accounts.familyId, userId, familyIds))
    )
    .limit(1);
  return row ?? null;
};

/** Cursor for a budget row, matching the `startDate desc, id asc` sort. */
export const budgetCursor = (row: { startDate: Date; id: string }): ListCursor => ({
  s: [row.startDate.toISOString()],
  i: row.id,
});

export const listBudgets = async (
  userId: string,
  familyId?: string | null,
  options: { limit?: number; cursor?: ListCursor | null } = {}
) => {
  const familyIds = await readableFamilyIds(userId);
  const filters: SQL[] = [readableScope(budgets.userId, budgets.familyId, userId, familyIds)];

  const family = familyNarrowing(budgets.familyId, familyId);
  if (family) filters.push(family);

  if (options.cursor) {
    const [startDate] = options.cursor.s;
    filters.push(
      sql`(${budgets.startDate} < ${startDate}::timestamptz OR (${budgets.startDate} = ${startDate}::timestamptz AND ${budgets.id} > ${options.cursor.i}::uuid))`
    );
  }

  return db
    .select()
    .from(budgets)
    .where(and(...filters))
    .orderBy(desc(budgets.startDate), asc(budgets.id))
    .limit(options.limit ?? DEFAULT_LIST_LIMIT);
};

export const findBudget = async (userId: string, id: string) => {
  const familyIds = await readableFamilyIds(userId);
  const [row] = await db
    .select()
    .from(budgets)
    .where(
      and(eq(budgets.id, id), readableScope(budgets.userId, budgets.familyId, userId, familyIds))
    )
    .limit(1);
  return row ?? null;
};

/** Cursor for a category row, matching `sortOrder asc, name asc, id asc`.
 *
 * `sortOrder` is the seeded ordering and it is not unique — several system rows
 * share it — so `name` is a real part of the key rather than padding, and `id`
 * makes the key total. A cursor carrying only `sortOrder` would repeat every row
 * that shares one.
 */
export const categoryCursor = (row: {
  sortOrder: number;
  name: string;
  id: string;
}): ListCursor => ({ s: [row.sortOrder, row.name], i: row.id });

export const listCategories = async (
  userId: string,
  options: { limit?: number; cursor?: ListCursor | null } = {}
) => {
  const filters: SQL[] = [or(eq(categories.userId, userId), eq(categories.isSystem, true)) as SQL];

  if (options.cursor) {
    filters.push(
      listCursorPredicate(
        [categories.sortOrder, categories.name, categories.id],
        ['integer', 'text', 'uuid'],
        options.cursor
      )
    );
  }

  return db
    .select()
    .from(categories)
    .where(and(...filters))
    .orderBy(asc(categories.sortOrder), asc(categories.name), asc(categories.id))
    .limit(options.limit ?? DEFAULT_LIST_LIMIT);
};

export const findCategory = async (userId: string, id: string) => {
  const [row] = await db
    .select()
    .from(categories)
    .where(
      and(eq(categories.id, id), or(eq(categories.userId, userId), eq(categories.isSystem, true)))
    )
    .limit(1);
  return row ?? null;
};

export const listLoans = async (
  userId: string,
  familyId?: string | null,
  options: { limit?: number; cursor?: ListCursor | null } = {}
) => {
  const familyIds = await readableFamilyIds(userId);
  const filters: SQL[] = [readableScope(loans.userId, loans.familyId, userId, familyIds)];

  const family = familyNarrowing(loans.familyId, familyId);
  if (family) filters.push(family);

  if (options.cursor) {
    const [createdAt] = options.cursor.s;
    filters.push(
      sql`(${loans.createdAt} < ${createdAt}::timestamptz OR (${loans.createdAt} = ${createdAt}::timestamptz AND ${loans.id} > ${options.cursor.i}::uuid))`
    );
  }

  return db
    .select()
    .from(loans)
    .where(and(...filters))
    .orderBy(desc(loans.createdAt), asc(loans.id))
    .limit(options.limit ?? DEFAULT_LIST_LIMIT);
};

export const findLoan = async (userId: string, id: string) => {
  const familyIds = await readableFamilyIds(userId);
  const [row] = await db
    .select()
    .from(loans)
    .where(and(eq(loans.id, id), readableScope(loans.userId, loans.familyId, userId, familyIds)))
    .limit(1);
  return row ?? null;
};

/**
 * Payments against one loan, newest first.
 *
 * Reached through `findLoan` first, so a caller who cannot read the loan gets a
 * 404 before any payment rows are touched. Filtering payments by `loanId` alone
 * would be enough to return nothing for a stranger, but "nothing" and "not yours"
 * would then look identical to the client, and a loan id is guessable enough that
 * the distinction matters.
 */
export const listLoanPayments = async (userId: string, loanId: string) => {
  const loan = await findLoan(userId, loanId);
  if (!loan) return null;

  return db
    .select()
    .from(loanPayments)
    .where(eq(loanPayments.loanId, loanId))
    .orderBy(desc(loanPayments.paymentDate), desc(loanPayments.createdAt));
};

export const loanCursor = (row: { createdAt: Date; id: string }): ListCursor => ({
  s: [row.createdAt.toISOString()],
  i: row.id,
});

/**
 * Cursor for a recurring row, matching `nextRunDate asc, id asc`.
 *
 * Recurring rows are personal only — the table has no `family_id` — and they sort
 * by when they next run, not when they were created, because that is the order
 * the screen shows and the order a person thinks in: what is due next.
 */
export const recurringCursor = (row: { nextRunDate: string; id: string }): ListCursor => ({
  s: [row.nextRunDate],
  i: row.id,
});

export const listRecurringTransactions = async (
  userId: string,
  options: { limit?: number; cursor?: ListCursor | null } = {}
) => {
  const filters: SQL[] = [eq(recurringTransactions.userId, userId)];

  if (options.cursor) {
    const [nextRunDate] = options.cursor.s;
    filters.push(
      sql`(${recurringTransactions.nextRunDate} > ${nextRunDate}::date OR (${recurringTransactions.nextRunDate} = ${nextRunDate}::date AND ${recurringTransactions.id} > ${options.cursor.i}::uuid))`
    );
  }

  return db
    .select()
    .from(recurringTransactions)
    .where(and(...filters))
    .orderBy(asc(recurringTransactions.nextRunDate), asc(recurringTransactions.id))
    .limit(options.limit ?? DEFAULT_LIST_LIMIT);
};

export const findRecurringTransaction = async (userId: string, id: string) => {
  const [row] = await db
    .select()
    .from(recurringTransactions)
    .where(and(eq(recurringTransactions.id, id), eq(recurringTransactions.userId, userId)))
    .limit(1);
  return row ?? null;
};

/** Exported so the write path can assert a recurring row is the caller's own. */
export const writableFamilyIds = getWritableFamilyIds;
