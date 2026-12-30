'use server';

import { eq } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';

import { assertAuthWrite } from '@/lib/actions/_shared/access';
import { applyBalanceEffect, reverseBalanceEffect } from '@/lib/actions/_shared/balance';
import { actionFailure } from '@/lib/actions/_shared/errors';
import {
  beginIdempotentOperation,
  completeIdempotencyKey,
} from '@/lib/actions/_shared/idempotency';
import {
  assertAccountWritable,
  assertCategoryUsable,
  getWritableFamilyIds,
  resolveWriteFamilyId,
} from '@/lib/actions/_shared/ownership';
import { revalidateFinanceCache } from '@/lib/ai/cache';
import { db } from '@/lib/db';
import { transactions } from '@/lib/db/schema';
import {
  type CreateTransactionInput,
  type UpdateTransactionInput,
  createTransactionSchema,
  updateTransactionSchema,
} from '@/lib/validations/transaction';
import { type ActionResult } from '@/types';

import type { Transaction } from '@/lib/db/schema/transactions';

// Invalidates the AI assistant's cached spend aggregations (`lib/ai/cache.ts`)
// so a user never gets a stale answer right after logging a transaction.
const revalidate = (userId: string) => {
  revalidatePath('/', 'layout');
  revalidateFinanceCache(userId);
};

/**
 * The transaction a caller may edit: their own, or one filed under a family
 * they can write to (active membership, not `viewer`).
 *
 * The old code looked up by `userId` only and called `assertAuthWrite()` with
 * no family id, so the membership and role check was skipped and a `viewer`
 * could edit or delete shared rows through the Drizzle path, bypassing the RLS
 * policy that guards the read path.
 */
const findWritableTransaction = async (
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  userId: string,
  id: string
) => {
  const row = await tx.query.transactions.findFirst({ where: eq(transactions.id, id) });
  if (!row) return undefined;

  if (row.userId === userId) {
    await assertAccountWritable(tx, userId, row.accountId);
    return row;
  }

  // Written by somebody else. Only a family scope the caller can write to
  // makes it editable, mirroring `transactions_write_own_or_family_non_viewer`.
  if (row.familyId) {
    const writableFamilies = await getWritableFamilyIds(tx, userId);
    if (writableFamilies.includes(row.familyId)) {
      await assertAccountWritable(tx, userId, row.accountId);
      return row;
    }
  }

  return undefined;
};

export const createTransactionAction = async (
  input: CreateTransactionInput,
  idempotencyKey?: string
): Promise<ActionResult<Transaction>> => {
  const parsed = createTransactionSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' };
  }

  try {
    const { userId } = await assertAuthWrite(parsed.data.familyId);
    const data = parsed.data;

    const result = await db.transaction(async (tx) => {
      if (idempotencyKey) {
        const claim = await beginIdempotentOperation<{ id: string }>(tx, {
          userId,
          key: idempotencyKey,
          operation: 'transaction.create',
          payload: data,
        });

        if (claim.replayed) {
          const replayed = await tx.query.transactions.findFirst({
            where: eq(transactions.id, claim.response.id),
          });
          if (!replayed) return { success: false as const, error: 'Transaction not found' };
          return { success: true as const, data: replayed };
        }
      }

      // Ownership and family scope come from the account, never from the
      // client. A transfer's destination is checked in the same pass.
      const account = await assertAccountWritable(tx, userId, data.accountId);
      const familyId = resolveWriteFamilyId(account, data.familyId);

      if (data.categoryId) await assertCategoryUsable(tx, userId, data.categoryId);

      if (data.type === 'transfer') {
        await assertAccountWritable(tx, userId, data.toAccountId as string);
      }

      const [transaction] = await tx
        .insert(transactions)
        .values({
          userId,
          familyId,
          accountId: data.accountId,
          categoryId: data.categoryId ?? null,
          toAccountId: data.toAccountId ?? null,
          type: data.type,
          status: data.status,
          amount: data.amount.toString(),
          currency: data.currency,
          description: data.description ?? null,
          notes: data.notes ?? null,
          transactionDate: data.date,
          isRecurring: data.isRecurring,
          tags: data.tags.length > 0 ? data.tags : null,
        })
        .returning();

      if (!transaction) return { success: false as const, error: 'Failed to create transaction' };

      if (data.status === 'completed') {
        await applyBalanceEffect(tx, userId, {
          type: data.type,
          amount: data.amount,
          accountId: data.accountId,
          toAccountId: data.toAccountId,
        });
      }

      if (idempotencyKey) {
        await completeIdempotencyKey(tx, {
          userId,
          key: idempotencyKey,
          response: { id: transaction.id },
        });
      }

      return { success: true as const, data: transaction };
    });

    if (result.success) revalidate(userId);
    return result;
  } catch (error) {
    return actionFailure(error, 'Failed to create transaction', 'createTransactionAction');
  }
};

export const updateTransactionAction = async (
  input: UpdateTransactionInput,
  idempotencyKey?: string
): Promise<ActionResult<Transaction>> => {
  const parsed = updateTransactionSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' };
  }

  try {
    const { userId } = await assertAuthWrite();
    const data = parsed.data;

    const result = await db.transaction(async (tx) => {
      if (idempotencyKey) {
        const claim = await beginIdempotentOperation<{ id: string }>(tx, {
          userId,
          key: idempotencyKey,
          operation: 'transaction.update',
          payload: data,
        });

        if (claim.replayed) {
          const replayed = await tx.query.transactions.findFirst({
            where: eq(transactions.id, claim.response.id),
          });
          if (!replayed) return { success: false as const, error: 'Transaction not found' };
          return { success: true as const, data: replayed };
        }
      }

      const existing = await findWritableTransaction(tx, userId, data.id);
      if (!existing) return { success: false as const, error: 'Transaction not found' };

      // Any account the row is moved to must be writable, otherwise a caller
      // could shift somebody else's balance by re-pointing their own row.
      if (data.accountId !== undefined) {
        await assertAccountWritable(tx, userId, data.accountId);
      }
      if (data.toAccountId !== undefined && data.toAccountId !== null) {
        await assertAccountWritable(tx, userId, data.toAccountId);
      }
      if (data.categoryId !== undefined && data.categoryId !== null) {
        await assertCategoryUsable(tx, userId, data.categoryId);
      }

      // Reverse the old effect if it was completed
      if (existing.status === 'completed') {
        await reverseBalanceEffect(tx, userId, {
          type: existing.type,
          amount: parseFloat(existing.amount),
          accountId: existing.accountId,
          toAccountId: existing.toAccountId ?? undefined,
        });
      }

      const [updated] = await tx
        .update(transactions)
        .set({
          ...(data.accountId !== undefined && { accountId: data.accountId }),
          ...(data.categoryId !== undefined && { categoryId: data.categoryId }),
          ...(data.toAccountId !== undefined && { toAccountId: data.toAccountId }),
          ...(data.type !== undefined && { type: data.type }),
          ...(data.status !== undefined && { status: data.status }),
          ...(data.amount !== undefined && { amount: data.amount.toString() }),
          ...(data.currency !== undefined && { currency: data.currency }),
          ...(data.description !== undefined && { description: data.description }),
          ...(data.notes !== undefined && { notes: data.notes }),
          ...(data.date !== undefined && { transactionDate: data.date }),
          ...(data.isRecurring !== undefined && { isRecurring: data.isRecurring }),
          ...(data.tags !== undefined && { tags: data.tags.length > 0 ? data.tags : null }),
          updatedAt: new Date(),
        })
        .where(eq(transactions.id, data.id))
        .returning();

      if (!updated) return { success: false as const, error: 'Failed to update transaction' };

      // Apply new effect if completed
      const newStatus = data.status ?? existing.status;
      const newType = data.type ?? existing.type;
      const newAmount = data.amount ?? parseFloat(existing.amount);
      const newAccountId = data.accountId ?? existing.accountId;
      const newToAccountId = data.toAccountId ?? existing.toAccountId ?? undefined;

      if (newStatus === 'completed') {
        await applyBalanceEffect(tx, userId, {
          type: newType,
          amount: newAmount,
          accountId: newAccountId,
          toAccountId: newToAccountId,
        });
      }

      if (idempotencyKey) {
        await completeIdempotencyKey(tx, {
          userId,
          key: idempotencyKey,
          response: { id: updated.id },
        });
      }

      return { success: true as const, data: updated };
    });

    if (result.success) revalidate(userId);
    return result;
  } catch (error) {
    return actionFailure(error, 'Failed to update transaction', 'updateTransactionAction');
  }
};

export const deleteTransactionAction = async (
  id: string,
  idempotencyKey?: string
): Promise<ActionResult<{ id: string }>> => {
  try {
    const { userId } = await assertAuthWrite();

    const result = await db.transaction(async (tx) => {
      if (idempotencyKey) {
        const claim = await beginIdempotentOperation<{ id: string }>(tx, {
          userId,
          key: idempotencyKey,
          operation: 'transaction.delete',
          payload: { id },
        });

        if (claim.replayed) return { success: true as const, data: claim.response };
      }

      const existing = await findWritableTransaction(tx, userId, id);
      if (!existing) return { success: false as const, error: 'Transaction not found' };

      if (existing.status === 'completed') {
        await reverseBalanceEffect(tx, userId, {
          type: existing.type,
          amount: parseFloat(existing.amount),
          accountId: existing.accountId,
          toAccountId: existing.toAccountId ?? undefined,
        });
      }

      await tx.delete(transactions).where(eq(transactions.id, id));

      if (idempotencyKey) {
        await completeIdempotencyKey(tx, { userId, key: idempotencyKey, response: { id } });
      }

      return { success: true as const, data: { id } };
    });

    if (result.success) revalidate(userId);
    return result;
  } catch (error) {
    return actionFailure(error, 'Failed to delete transaction', 'deleteTransactionAction');
  }
};
