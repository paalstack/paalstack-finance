'use server';

import { and, eq } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';

import { assertAuthWrite } from '@/lib/actions/_shared/access';
import { applyBalanceEffect } from '@/lib/actions/_shared/balance';
import { actionFailure } from '@/lib/actions/_shared/errors';
import {
  beginIdempotentOperation,
  completeIdempotencyKey,
} from '@/lib/actions/_shared/idempotency';
import {
  assertAccountWritable,
  assertCategoryUsable,
  resolveWriteFamilyId,
} from '@/lib/actions/_shared/ownership';
import { db } from '@/lib/db';
import { recurringTransactions, transactions } from '@/lib/db/schema';
import { nextRunDate } from '@/lib/recurring/schedule';
import { toISODateString } from '@/lib/utils/date';
import {
  type CreateRecurringTransactionInput,
  type UpdateRecurringTransactionInput,
  type RecurringFrequencyValue,
  createRecurringTransactionSchema,
  updateRecurringTransactionSchema,
} from '@/lib/validations/recurring-transaction';
import { type ActionResult } from '@/types';

import type { RecurringTransaction } from '@/lib/db/schema/recurring-transactions';
import type { Transaction } from '@/lib/db/schema/transactions';

const revalidate = () => revalidatePath('/', 'layout');

/**
 * One advance rule for the whole codebase.
 *
 * This used to be a private copy here. The scheduled runner needs the same
 * arithmetic, and two copies of "what is a month later" is how a 31st-of-the-month
 * bill quietly becomes the 28th on one path and stays the 31st on the other.
 */
const computeNextRunDate = (from: Date | string, frequency: RecurringFrequencyValue): string =>
  nextRunDate(typeof from === 'string' ? from : toISODateString(from), frequency);

export const createRecurringTransactionAction = async (
  input: CreateRecurringTransactionInput
): Promise<ActionResult<RecurringTransaction>> => {
  const parsed = createRecurringTransactionSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' };
  }

  try {
    const { userId } = await assertAuthWrite();
    const data = parsed.data;

    const result = await db.transaction(async (tx) => {
      await assertAccountWritable(tx, userId, data.accountId);
      if (data.type === 'transfer') {
        await assertAccountWritable(tx, userId, data.toAccountId as string);
      }
      if (data.categoryId) await assertCategoryUsable(tx, userId, data.categoryId);

      const firstRunDate = computeNextRunDate(data.startDate, data.frequency);

      const [recurring] = await tx
        .insert(recurringTransactions)
        .values({
          userId,
          accountId: data.accountId,
          categoryId: data.categoryId ?? null,
          toAccountId: data.toAccountId ?? null,
          type: data.type,
          amount: data.amount.toString(),
          currency: data.currency,
          notes: data.notes ?? null,
          frequency: data.frequency,
          startDate: data.startDate,
          endDate: data.endDate ?? null,
          nextRunDate: firstRunDate,
          autoPost: data.autoPost,
        })
        .returning();

      if (!recurring) {
        return { success: false as const, error: 'Failed to create recurring transaction' };
      }
      return { success: true as const, data: recurring };
    });

    if (result.success) revalidate();
    return result;
  } catch (error) {
    return actionFailure(
      error,
      'Failed to create recurring transaction',
      'createRecurringTransactionAction'
    );
  }
};

export const updateRecurringTransactionAction = async (
  input: UpdateRecurringTransactionInput
): Promise<ActionResult<RecurringTransaction>> => {
  const parsed = updateRecurringTransactionSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' };
  }

  try {
    const { userId } = await assertAuthWrite();
    const data = parsed.data;

    const result = await db.transaction(async (tx) => {
      const existing = await tx.query.recurringTransactions.findFirst({
        where: and(eq(recurringTransactions.id, data.id), eq(recurringTransactions.userId, userId)),
      });
      if (!existing) return { success: false as const, error: 'Recurring transaction not found' };

      if (data.accountId !== undefined) {
        await assertAccountWritable(tx, userId, data.accountId);
      }
      if (data.toAccountId !== undefined && data.toAccountId !== null) {
        await assertAccountWritable(tx, userId, data.toAccountId);
      }
      if (data.categoryId !== undefined && data.categoryId !== null) {
        await assertCategoryUsable(tx, userId, data.categoryId);
      }

      // Recompute the next run if frequency or start date changed
      let advancedDate: string | undefined;
      if (data.frequency || data.startDate) {
        const freq = data.frequency ?? existing.frequency;
        const start = new Date(data.startDate ?? existing.startDate);
        advancedDate = computeNextRunDate(start, freq);
      }

      const [updated] = await tx
        .update(recurringTransactions)
        .set({
          ...(data.accountId !== undefined && { accountId: data.accountId }),
          ...(data.categoryId !== undefined && { categoryId: data.categoryId }),
          ...(data.toAccountId !== undefined && { toAccountId: data.toAccountId }),
          ...(data.type !== undefined && { type: data.type }),
          ...(data.amount !== undefined && { amount: data.amount.toString() }),
          ...(data.currency !== undefined && { currency: data.currency }),
          ...(data.notes !== undefined && { notes: data.notes }),
          ...(data.frequency !== undefined && { frequency: data.frequency }),
          ...(data.startDate !== undefined && { startDate: data.startDate }),
          ...(data.endDate !== undefined && { endDate: data.endDate }),
          ...(data.autoPost !== undefined && { autoPost: data.autoPost }),
          ...(data.isActive !== undefined && { isActive: data.isActive }),
          ...(advancedDate !== undefined && { nextRunDate: advancedDate }),
          updatedAt: new Date(),
        })
        .where(and(eq(recurringTransactions.id, data.id), eq(recurringTransactions.userId, userId)))
        .returning();

      if (!updated) {
        return { success: false as const, error: 'Failed to update recurring transaction' };
      }
      return { success: true as const, data: updated };
    });

    if (result.success) revalidate();
    return result;
  } catch (error) {
    return actionFailure(
      error,
      'Failed to update recurring transaction',
      'updateRecurringTransactionAction'
    );
  }
};

export const deleteRecurringTransactionAction = async (
  id: string
): Promise<ActionResult<{ id: string }>> => {
  try {
    const { userId } = await assertAuthWrite();

    const existing = await db.query.recurringTransactions.findFirst({
      where: and(eq(recurringTransactions.id, id), eq(recurringTransactions.userId, userId)),
    });
    if (!existing) return { success: false, error: 'Recurring transaction not found' };

    // Soft-delete: set isActive false
    await db
      .update(recurringTransactions)
      .set({ isActive: false, updatedAt: new Date() })
      .where(and(eq(recurringTransactions.id, id), eq(recurringTransactions.userId, userId)));

    revalidate();
    return { success: true, data: { id } };
  } catch (error) {
    return actionFailure(
      error,
      'Failed to delete recurring transaction',
      'deleteRecurringTransactionAction'
    );
  }
};

export const postRecurringTransactionNowAction = async (
  id: string,
  idempotencyKey?: string
): Promise<
  ActionResult<{ recurringTransaction: RecurringTransaction; transaction: Transaction }>
> => {
  try {
    const { userId } = await assertAuthWrite();

    const result = await db.transaction(async (tx) => {
      if (idempotencyKey) {
        const claim = await beginIdempotentOperation<{ transactionId: string }>(tx, {
          userId,
          key: idempotencyKey,
          operation: 'recurring.post',
          payload: { id },
        });

        if (claim.replayed) {
          const [replayedTx, replayedRecurring] = await Promise.all([
            tx.query.transactions.findFirst({
              where: eq(transactions.id, claim.response.transactionId),
            }),
            tx.query.recurringTransactions.findFirst({
              where: and(
                eq(recurringTransactions.id, id),
                eq(recurringTransactions.userId, userId)
              ),
            }),
          ]);
          if (!replayedTx || !replayedRecurring) {
            return { success: false as const, error: 'Recurring transaction not found' };
          }
          return {
            success: true as const,
            data: { recurringTransaction: replayedRecurring, transaction: replayedTx },
          };
        }
      }

      const recurring = await tx.query.recurringTransactions.findFirst({
        where: and(eq(recurringTransactions.id, id), eq(recurringTransactions.userId, userId)),
      });
      if (!recurring) return { success: false as const, error: 'Recurring transaction not found' };

      const account = await assertAccountWritable(tx, userId, recurring.accountId);
      if (recurring.type === 'transfer') {
        await assertAccountWritable(tx, userId, recurring.toAccountId as string);
      }

      const today = toISODateString(new Date());
      // `recurring_transactions` has no family column; the account decides the
      // scope the posted transaction lands in.
      const familyId = resolveWriteFamilyId(account);

      const [transaction] = await tx
        .insert(transactions)
        .values({
          userId,
          familyId,
          accountId: recurring.accountId,
          categoryId: recurring.categoryId ?? null,
          toAccountId: recurring.toAccountId ?? null,
          type: recurring.type,
          status: 'completed',
          amount: recurring.amount,
          currency: recurring.currency,
          notes: recurring.notes ?? null,
          transactionDate: today,
          isRecurring: true,
          recurringId: recurring.id,
        })
        .returning();

      if (!transaction) return { success: false as const, error: 'Failed to create transaction' };

      await applyBalanceEffect(tx, userId, {
        type: recurring.type,
        amount: parseFloat(recurring.amount),
        accountId: recurring.accountId,
        toAccountId: recurring.toAccountId ?? undefined,
      });

      const advancedDate = computeNextRunDate(recurring.nextRunDate, recurring.frequency);

      const [updatedRecurring] = await tx
        .update(recurringTransactions)
        .set({ lastRunDate: today, nextRunDate: advancedDate, updatedAt: new Date() })
        .where(and(eq(recurringTransactions.id, id), eq(recurringTransactions.userId, userId)))
        .returning();

      if (!updatedRecurring) {
        return { success: false as const, error: 'Failed to advance schedule' };
      }

      if (idempotencyKey) {
        await completeIdempotencyKey(tx, {
          userId,
          key: idempotencyKey,
          response: { transactionId: transaction.id },
        });
      }

      return {
        success: true as const,
        data: { recurringTransaction: updatedRecurring, transaction },
      };
    });

    if (result.success) revalidate();
    return result;
  } catch (error) {
    return actionFailure(
      error,
      'Failed to post recurring transaction',
      'postRecurringTransactionNowAction'
    );
  }
};
