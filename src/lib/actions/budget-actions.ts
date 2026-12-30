'use server';

import { and, eq } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';

import { assertAuthWrite } from '@/lib/actions/_shared/access';
import { actionFailure } from '@/lib/actions/_shared/errors';
import { assertCategoryUsable } from '@/lib/actions/_shared/ownership';
import { revalidateFinanceCache } from '@/lib/ai/cache';
import { db } from '@/lib/db';
import { budgets } from '@/lib/db/schema';
import {
  type CreateBudgetInput,
  type UpdateBudgetInput,
  createBudgetSchema,
  updateBudgetSchema,
} from '@/lib/validations/budget';
import { type ActionResult } from '@/types';

import type { Budget } from '@/lib/db/schema/budgets';

const revalidate = (userId: string) => {
  revalidatePath('/', 'layout');
  revalidateFinanceCache(userId);
};

export const createBudgetAction = async (
  input: CreateBudgetInput
): Promise<ActionResult<Budget>> => {
  const parsed = createBudgetSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' };
  }

  try {
    const { userId } = await assertAuthWrite(parsed.data.familyId);
    const data = parsed.data;

    const result = await db.transaction(async (tx) => {
      // The category must be usable by the caller, otherwise a budget could be
      // attached to somebody else's private category.
      if (data.categoryId) await assertCategoryUsable(tx, userId, data.categoryId);

      const [budget] = await tx
        .insert(budgets)
        .values({
          userId,
          familyId: data.familyId ?? null,
          categoryId: data.categoryId ?? null,
          name: data.name,
          amount: data.amount.toString(),
          currency: data.currency,
          period: data.period,
          startDate: new Date(data.startDate),
          endDate: data.endDate ? new Date(data.endDate) : null,
          rollover: data.rollover,
          alertThreshold: data.alertThreshold.toString(),
          notes: data.notes ?? null,
        })
        .returning();

      if (!budget) return { success: false as const, error: 'Failed to create budget' };
      return { success: true as const, data: budget };
    });

    if (result.success) revalidate(userId);
    return result;
  } catch (error) {
    return actionFailure(error, 'Failed to create budget', 'createBudgetAction');
  }
};

export const updateBudgetAction = async (
  input: UpdateBudgetInput
): Promise<ActionResult<Budget>> => {
  const parsed = updateBudgetSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' };
  }

  try {
    const { userId } = await assertAuthWrite();
    const data = parsed.data;

    const result = await db.transaction(async (tx) => {
      const existing = await tx.query.budgets.findFirst({
        where: and(eq(budgets.id, data.id), eq(budgets.userId, userId)),
      });
      if (!existing) return { success: false as const, error: 'Budget not found' };

      if (data.categoryId !== undefined && data.categoryId !== null) {
        await assertCategoryUsable(tx, userId, data.categoryId);
      }

      const [updated] = await tx
        .update(budgets)
        .set({
          ...(data.categoryId !== undefined && { categoryId: data.categoryId }),
          ...(data.name !== undefined && { name: data.name }),
          ...(data.amount !== undefined && { amount: data.amount.toString() }),
          ...(data.currency !== undefined && { currency: data.currency }),
          ...(data.period !== undefined && { period: data.period }),
          ...(data.startDate !== undefined && { startDate: new Date(data.startDate) }),
          ...(data.endDate !== undefined && { endDate: new Date(data.endDate) }),
          ...(data.rollover !== undefined && { rollover: data.rollover }),
          ...(data.alertThreshold !== undefined && {
            alertThreshold: data.alertThreshold.toString(),
          }),
          ...(data.notes !== undefined && { notes: data.notes }),
          updatedAt: new Date(),
        })
        .where(and(eq(budgets.id, data.id), eq(budgets.userId, userId)))
        .returning();

      if (!updated) return { success: false as const, error: 'Failed to update budget' };
      return { success: true as const, data: updated };
    });

    if (result.success) revalidate(userId);
    return result;
  } catch (error) {
    return actionFailure(error, 'Failed to update budget', 'updateBudgetAction');
  }
};

export const deleteBudgetAction = async (id: string): Promise<ActionResult<{ id: string }>> => {
  try {
    const { userId } = await assertAuthWrite();

    const existing = await db.query.budgets.findFirst({
      where: and(eq(budgets.id, id), eq(budgets.userId, userId)),
    });
    if (!existing) return { success: false, error: 'Budget not found' };

    await db.delete(budgets).where(and(eq(budgets.id, id), eq(budgets.userId, userId)));

    revalidate(userId);
    return { success: true, data: { id } };
  } catch (error) {
    return actionFailure(error, 'Failed to delete budget', 'deleteBudgetAction');
  }
};
