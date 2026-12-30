import { and, eq, sql } from 'drizzle-orm';

import { accounts } from '@/lib/db/schema';
import { ForbiddenError } from '@/lib/utils/error';

import {
  assertAccountsWritable,
  getWritableFamilyIds,
  writableAccountPredicate,
} from './ownership';
import { type DbExecutor } from './types';

type BalanceEffect = {
  type: 'income' | 'expense' | 'transfer';
  amount: number;
  accountId: string;
  toAccountId?: string;
};

/** Which way each transaction type moves money. */
const signedDelta = (type: BalanceEffect['type'], amount: number): number =>
  type === 'income' ? amount : -amount;

/**
 * WHERE clause for a balance UPDATE: primary key plus the ownership
 * predicate, so the statement cannot touch a row the caller may not write.
 */
const writableScopeFilter = (userId: string, familyIds: string[], accountId: string) => {
  const predicate = writableAccountPredicate(userId, familyIds);
  return predicate ? and(eq(accounts.id, accountId), predicate) : eq(accounts.id, accountId);
};

/**
 * Applies a balance effect atomically within a Drizzle transaction.
 * income   → +amount on accountId
 * expense  → -amount on accountId
 * transfer → -amount on accountId, +amount on toAccountId
 *
 * Two independent barriers protect the mutation. `assertAccountsWritable`
 * fails fast with a clear error, and the `WHERE` clause on every UPDATE
 * re-asserts the ownership predicate, so a caller that skipped the guard
 * matches zero rows instead of moving money on an account it does not own.
 * This closes the cross-tenant balance mutation: the old code updated by
 * primary key alone, so a transaction pointed at a stranger's account shifted
 * that stranger's balance.
 */
export const applyBalanceEffect = async (
  tx: DbExecutor,
  userId: string,
  effect: BalanceEffect
): Promise<void> => {
  const { type, amount, accountId, toAccountId } = effect;

  if (type === 'transfer' && !toAccountId) {
    throw new ForbiddenError('Transfer requires a destination account');
  }

  const targetIds = type === 'transfer' ? [accountId, toAccountId as string] : [accountId];
  await assertAccountsWritable(tx, userId, targetIds);

  const familyIds = await getWritableFamilyIds(tx, userId);
  const delta = signedDelta(type, amount);

  const touched = await tx
    .update(accounts)
    .set({ balance: sql`${accounts.balance} + ${delta.toString()}`, updatedAt: new Date() })
    .where(writableScopeFilter(userId, familyIds, accountId))
    .returning({ id: accounts.id });

  if (touched.length !== 1) {
    throw new ForbiddenError('Account is not writable by this user');
  }

  if (type === 'transfer') {
    const destination = toAccountId as string;
    const credited = await tx
      .update(accounts)
      .set({ balance: sql`${accounts.balance} + ${amount.toString()}`, updatedAt: new Date() })
      .where(writableScopeFilter(userId, familyIds, destination))
      .returning({ id: accounts.id });

    if (credited.length !== 1) {
      throw new ForbiddenError('Destination account is not writable by this user');
    }
  }
};

/**
 * Reverses a previously applied balance effect (used on update/delete).
 * Applies the inverse of `applyBalanceEffect` under the same ownership
 * predicate.
 */
export const reverseBalanceEffect = async (
  tx: DbExecutor,
  userId: string,
  effect: BalanceEffect
): Promise<void> => {
  const { type, amount, accountId, toAccountId } = effect;

  if (type === 'transfer' && !toAccountId) {
    throw new ForbiddenError('Transfer reversal requires a destination account');
  }

  const targetIds = type === 'transfer' ? [accountId, toAccountId as string] : [accountId];
  await assertAccountsWritable(tx, userId, targetIds);

  const familyIds = await getWritableFamilyIds(tx, userId);
  const delta = -signedDelta(type, amount);

  const touched = await tx
    .update(accounts)
    .set({ balance: sql`${accounts.balance} + ${delta.toString()}`, updatedAt: new Date() })
    .where(writableScopeFilter(userId, familyIds, accountId))
    .returning({ id: accounts.id });

  if (touched.length !== 1) {
    throw new ForbiddenError('Account is not writable by this user');
  }

  if (type === 'transfer') {
    const destination = toAccountId as string;
    const credited = await tx
      .update(accounts)
      .set({ balance: sql`${accounts.balance} - ${amount.toString()}`, updatedAt: new Date() })
      .where(writableScopeFilter(userId, familyIds, destination))
      .returning({ id: accounts.id });

    if (credited.length !== 1) {
      throw new ForbiddenError('Destination account is not writable by this user');
    }
  }
};

export type { BalanceEffect };
