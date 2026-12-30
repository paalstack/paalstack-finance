'use server';

import { and, eq } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';

import { assertAuthWrite } from '@/lib/actions/_shared/access';
import { actionFailure } from '@/lib/actions/_shared/errors';
import { db } from '@/lib/db';
import { accounts } from '@/lib/db/schema';
import {
  type CreateAccountInput,
  createAccountSchema,
  updateAccountSchema,
} from '@/lib/validations/account';
import { type ActionResult } from '@/types';

import type { Account } from '@/lib/db/schema/accounts';

const revalidate = () => revalidatePath('/', 'layout');

export const createAccountAction = async (
  input: CreateAccountInput
): Promise<ActionResult<Account>> => {
  const parsed = createAccountSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' };
  }

  try {
    const { userId } = await assertAuthWrite(parsed.data.familyId);
    const data = parsed.data;

    const account = await db.transaction(async (tx) => {
      // If isDefault, unset all existing defaults for this user first
      if (data.isDefault) {
        await tx
          .update(accounts)
          .set({ isDefault: false })
          .where(and(eq(accounts.userId, userId), eq(accounts.isDefault, true)));
      }

      const [created] = await tx
        .insert(accounts)
        .values({
          userId,
          name: data.name,
          type: data.type,
          balance: data.balance.toString(),
          currency: data.currency,
          color: data.color,
          icon: data.icon,
          isDefault: data.isDefault,
          notes: data.notes ?? null,
          familyId: data.familyId ?? null,
        })
        .returning();

      return created;
    });

    if (!account) return { success: false, error: 'Failed to create account' };

    revalidate();
    return { success: true, data: account };
  } catch (error) {
    return actionFailure(error, 'Failed to create account', 'createAccountAction');
  }
};

export const updateAccountAction = async (input: unknown): Promise<ActionResult<Account>> => {
  const parsed = updateAccountSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' };
  }

  try {
    const { userId } = await assertAuthWrite();
    const data = parsed.data;

    const existing = await db.query.accounts.findFirst({
      where: and(eq(accounts.id, data.id), eq(accounts.userId, userId)),
    });
    if (!existing) return { success: false, error: 'Account not found' };

    const [updated] = await db
      .update(accounts)
      .set({
        ...(data.name !== undefined && { name: data.name }),
        ...(data.type !== undefined && { type: data.type }),
        ...(data.balance !== undefined && { balance: data.balance.toString() }),
        ...(data.currency !== undefined && { currency: data.currency }),
        ...(data.color !== undefined && { color: data.color }),
        ...(data.icon !== undefined && { icon: data.icon }),
        ...(data.isDefault !== undefined && { isDefault: data.isDefault }),
        ...(data.notes !== undefined && { notes: data.notes }),
        updatedAt: new Date(),
      })
      .where(and(eq(accounts.id, data.id), eq(accounts.userId, userId)))
      .returning();

    if (!updated) return { success: false, error: 'Failed to update account' };

    revalidate();
    return { success: true, data: updated };
  } catch (error) {
    return actionFailure(error, 'Failed to update account', 'updateAccountAction');
  }
};

export const archiveAccountAction = async (id: string): Promise<ActionResult<{ id: string }>> => {
  try {
    const { userId } = await assertAuthWrite();

    const existing = await db.query.accounts.findFirst({
      where: and(eq(accounts.id, id), eq(accounts.userId, userId)),
    });
    if (!existing) return { success: false, error: 'Account not found' };

    await db
      .update(accounts)
      .set({ isArchived: true, updatedAt: new Date() })
      .where(and(eq(accounts.id, id), eq(accounts.userId, userId)));

    revalidate();
    return { success: true, data: { id } };
  } catch (error) {
    return actionFailure(error, 'Failed to archive account', 'archiveAccountAction');
  }
};
