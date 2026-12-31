import {
  and,
  asc,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  lte,
  or,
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
  loans,
  recurringTransactions,
  transactions,
} from '@/lib/db/schema';

/**
 * Server-side reads for the REST layer.
 *
 * The web app queries Supabase directly from the browser and lets RLS decide
 * what a user can see. Mobile and MCP cannot do that: they hold an access token,
 * not a Supabase client, and a mobile app that talks to Postgres directly is a
 * mobile app that ships its database credentials.
 *
 * So these read through Drizzle on the server and filter by the caller's
 * user id plus the families they can write to — the same predicate the write
 * path uses. Deliberately the same predicate and not a parallel one: a read
 * that scopes differently from a write produces the worst class of bug, where a
 * user can see a row they cannot edit or edit a row they cannot see.
 *
 * Read scope is wider than write scope in one direction only: a `viewer` may
 * read family data but not write it. `getWritableFamilyIds` excludes viewers,
 * which is correct for writes and wrong for reads, so reads use
 * `readableFamilyIds` below.
 */

/** Families the caller can read: active membership of any role, viewers included. */
const readableFamilyIds = async (userId: string): Promise<string[]> => {
  const rows = await db
    .select({ familyId: familyMembers.familyId })
    .from(familyMembers)
    .where(and(eq(familyMembers.userId, userId), eq(familyMembers.status, 'active')));

  return rows.map((row) => row.familyId);
};

/**
 * Rows are visible when owned, or filed under a family the caller belongs to.
 *
 * `AnyColumn` rather than a concrete column type: every table here has the same
 * `user_id` / `family_id` pair, and typing it to one table's columns would force
 * a cast per call site, which is how a wrong column gets passed silently.
 */
const readableScope = (
  userIdColumn: AnyColumn,
  familyColumn: AnyColumn,
  userId: string,
  familyIds: string[]
): SQL => {
  const owned = eq(userIdColumn, userId);
  if (familyIds.length === 0) return owned;
  return or(owned, inArray(familyColumn, familyIds)) as SQL;
};

export type ListTransactionsOptions = {
  userId: string;
  accountId?: string;
  categoryId?: string;
  type?: string;
  status?: string;
  from?: string;
  to?: string;
  minAmount?: number;
  maxAmount?: number;
  search?: string;
  limit: number;
  offset: number;
};

export const listTransactions = async (options: ListTransactionsOptions) => {
  const familyIds = await readableFamilyIds(options.userId);
  const filters: SQL[] = [
    readableScope(transactions.userId, transactions.familyId, options.userId, familyIds),
  ];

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

  const where = and(...filters);

  const [rows, counted] = await Promise.all([
    db
      .select()
      .from(transactions)
      .where(where)
      .orderBy(desc(transactions.transactionDate), desc(transactions.createdAt))
      .limit(options.limit)
      .offset(options.offset),
    db.select({ id: transactions.id }).from(transactions).where(where),
  ]);

  return { items: rows, total: counted.length };
};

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

export const listAccounts = async (userId: string) => {
  const familyIds = await readableFamilyIds(userId);
  return db
    .select()
    .from(accounts)
    .where(
      and(
        readableScope(accounts.userId, accounts.familyId, userId, familyIds),
        eq(accounts.isArchived, false)
      )
    )
    .orderBy(desc(accounts.isDefault), asc(accounts.name));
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

export const listBudgets = async (userId: string) => {
  const familyIds = await readableFamilyIds(userId);
  return db
    .select()
    .from(budgets)
    .where(readableScope(budgets.userId, budgets.familyId, userId, familyIds))
    .orderBy(desc(budgets.startDate));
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

/**
 * Categories are per-user with a set of seeded system rows (`isSystem`). The
 * system rows have no owner in the usual sense, so they are always readable:
 * a caller who cannot see the system categories cannot categorise anything.
 */
export const listCategories = async (userId: string) =>
  db
    .select()
    .from(categories)
    .where(or(eq(categories.userId, userId), eq(categories.isSystem, true)))
    .orderBy(asc(categories.sortOrder), asc(categories.name));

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

export const listLoans = async (userId: string) => {
  const familyIds = await readableFamilyIds(userId);
  return db
    .select()
    .from(loans)
    .where(readableScope(loans.userId, loans.familyId, userId, familyIds))
    .orderBy(desc(loans.createdAt));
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

export const listRecurringTransactions = async (userId: string) =>
  db
    .select()
    .from(recurringTransactions)
    .where(eq(recurringTransactions.userId, userId))
    .orderBy(asc(recurringTransactions.nextRunDate));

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
