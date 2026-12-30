import { and, eq, inArray, isNull, or, type SQL } from 'drizzle-orm';

import { canWriteFamilyData } from '@/lib/auth/role-rank';
import { accounts, categories, familyMembers } from '@/lib/db/schema';
import { ForbiddenError, NotFoundError } from '@/lib/utils/error';

import { type DbExecutor } from './types';

/**
 * The single authorization predicate for "may this caller write to this
 * account". Every write path that moves money or attaches a transaction to an
 * account must go through here.
 *
 * It mirrors the RLS policy `accounts_write_own_or_family_non_viewer`
 * (migration 0012):
 *   - the caller owns the account, OR
 *   - the account belongs to a family the caller is an active non-viewer
 *     member of.
 *
 * Why one shared predicate instead of a check per call site: the original
 * write path verified account ownership on create only. Update and delete
 * accepted an `accountId` from the client and passed it straight to
 * `applyBalanceEffect`, which updates by primary key with no user filter, so a
 * caller could point their own transaction at somebody else's account and
 * shift that balance. One predicate, used by both the guard and the balance
 * mutation, removes the whole class.
 */

export type WritableAccount = {
  id: string;
  userId: string;
  familyId: string | null;
  currency: string;
  isArchived: boolean;
};

/** Drizzle predicate matching accounts the caller may write to. */
export const writableAccountPredicate = (userId: string, familyIds: string[]): SQL | undefined => {
  const owned = eq(accounts.userId, userId);
  if (familyIds.length === 0) return owned;
  return or(owned, inArray(accounts.familyId, familyIds));
};

/**
 * Family ids the caller may write into: active membership with at least the
 * `member` role. Fetched once per operation and reused for every account
 * check, so a multi-account write (transfer, family edit) costs one query,
 * not one per account.
 */
export const getWritableFamilyIds = async (tx: DbExecutor, userId: string): Promise<string[]> => {
  const rows = await tx
    .select({ familyId: familyMembers.familyId, role: familyMembers.role })
    .from(familyMembers)
    .where(and(eq(familyMembers.userId, userId), eq(familyMembers.status, 'active')));

  return rows.filter((row) => canWriteFamilyData(row.role)).map((row) => row.familyId);
};

/**
 * Loads every account in `accountIds` that the caller may write to, and throws
 * if any of them is not writable. "Does not exist" and "exists but is not
 * yours" both surface as NOT_FOUND, so the caller cannot use the error to
 * probe for other users' account ids.
 */
export const assertAccountsWritable = async (
  tx: DbExecutor,
  userId: string,
  accountIds: string[]
): Promise<Map<string, WritableAccount>> => {
  const unique = [...new Set(accountIds.filter(Boolean))];
  if (unique.length === 0) return new Map();

  const familyIds = await getWritableFamilyIds(tx, userId);
  const predicate = writableAccountPredicate(userId, familyIds);

  const rows = await tx
    .select({
      id: accounts.id,
      userId: accounts.userId,
      familyId: accounts.familyId,
      currency: accounts.currency,
      isArchived: accounts.isArchived,
    })
    .from(accounts)
    .where(predicate ? and(inArray(accounts.id, unique), predicate) : inArray(accounts.id, unique));

  const byId = new Map<string, WritableAccount>(rows.map((row) => [row.id, row]));

  const missing = unique.filter((id) => !byId.has(id));
  if (missing.length > 0) throw new NotFoundError('Account');

  return byId;
};

/** Same predicate, single account, returning the row for family scope and currency. */
export const assertAccountWritable = async (
  tx: DbExecutor,
  userId: string,
  accountId: string
): Promise<WritableAccount> => {
  const map = await assertAccountsWritable(tx, userId, [accountId]);
  const account = map.get(accountId);
  if (!account) throw new NotFoundError('Account');
  return account;
};

/**
 * Categories are usable when they are the caller's own or a shared system
 * default (`user_id IS NULL AND is_system`). Mirrors the RLS policy
 * `categories_select_own_or_system` (migration 0001).
 */
export const assertCategoryUsable = async (
  tx: DbExecutor,
  userId: string,
  categoryId: string
): Promise<void> => {
  const rows = await tx
    .select({ id: categories.id })
    .from(categories)
    .where(
      and(
        eq(categories.id, categoryId),
        or(
          eq(categories.userId, userId),
          and(isNull(categories.userId), eq(categories.isSystem, true))
        )
      )
    )
    .limit(1);

  if (rows.length === 0) throw new NotFoundError('Category');
};

/**
 * Resolves the family scope a write should be recorded under.
 *
 * The account decides, not the client: a personal account yields no family
 * scope, a family account yields that family. If the client also sent a
 * `familyId` it must match, so a caller cannot file a transaction into a
 * family while pointing at an account outside it.
 */
export const resolveWriteFamilyId = (
  account: WritableAccount,
  requestedFamilyId?: string | null
): string | null => {
  const scope = account.familyId ?? null;

  if (requestedFamilyId && requestedFamilyId !== scope) {
    throw new ForbiddenError('This account does not belong to the requested family');
  }

  return scope;
};
