'use server';

import { eq } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';

import { assertAuthWrite } from '@/lib/actions/_shared/access';
import { actionFailure } from '@/lib/actions/_shared/errors';
import { db } from '@/lib/db';
import { cashflowSettings } from '@/lib/db/schema';
import {
  type UpdateCashflowSettingsInput,
  updateCashflowSettingsSchema,
} from '@/lib/validations/cashflow';
import { type ActionResult } from '@/types';

import type { CashflowSettings as CashflowSettingsRow } from '@/lib/db/schema/cashflow-settings';

/**
 * Saves the cash-flow settings.
 *
 * An upsert rather than an update, because the row is created lazily: a user who
 * opens the settings screen on a fresh account has no row, and a plain UPDATE would
 * match zero rows and report success.
 *
 * The money columns are written as decimal strings via `toFixed(2)`, never as the
 * number that arrived. A float that has been through JSON is not the value the user
 * typed, and `numeric(15,2)` is exact, so the conversion happens once at the boundary
 * and the database keeps the exact decimal.
 */
export const updateCashflowSettingsAction = async (
  input: UpdateCashflowSettingsInput
): Promise<ActionResult<CashflowSettingsRow>> => {
  const parsed = updateCashflowSettingsSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' };
  }

  try {
    const { userId } = await assertAuthWrite();
    const data = parsed.data;

    const patch = {
      ...(data.safetyBuffer !== undefined && { safetyBuffer: data.safetyBuffer.toFixed(2) }),
      ...(data.lowBalanceThreshold !== undefined && {
        lowBalanceThreshold: data.lowBalanceThreshold.toFixed(2),
      }),
      ...(data.salaryDay !== undefined && { salaryDay: data.salaryDay }),
      ...(data.forecastHorizonDays !== undefined && {
        forecastHorizonDays: data.forecastHorizonDays,
      }),
      ...(data.bounceWarningDays !== undefined && {
        bounceWarningDays: data.bounceWarningDays,
      }),
      ...(data.notifyInApp !== undefined && { notifyInApp: data.notifyInApp }),
      ...(data.notifyEmail !== undefined && { notifyEmail: data.notifyEmail }),
      ...(data.notifyPush !== undefined && { notifyPush: data.notifyPush }),
      ...(data.weeklyVerdictEnabled !== undefined && {
        weeklyVerdictEnabled: data.weeklyVerdictEnabled,
      }),
      ...(data.verdictLanguage !== undefined && { verdictLanguage: data.verdictLanguage }),
    };

    const [saved] = await db
      .insert(cashflowSettings)
      .values({ userId, ...patch })
      .onConflictDoUpdate({
        target: cashflowSettings.userId,
        set: { ...patch, updatedAt: new Date() },
      })
      .returning();

    if (!saved) return { success: false, error: 'Failed to save settings' };

    /**
     * The home screen and the verdict both read these values, so both are
     * invalidated. A buffer change that does not refresh the home screen is a
     * setting the user believes they changed and did not.
     */
    revalidatePath('/', 'layout');

    return { success: true, data: saved };
  } catch (error) {
    return actionFailure(error, 'Failed to save settings', 'updateCashflowSettingsAction');
  }
};

/** Reads the row without creating it, for the settings form. */
export const readCashflowSettingsAction = async (): Promise<
  ActionResult<CashflowSettingsRow | null>
> => {
  try {
    const { userId } = await assertAuthWrite();
    const row = await db.query.cashflowSettings.findFirst({
      where: eq(cashflowSettings.userId, userId),
    });

    return { success: true, data: row ?? null };
  } catch (error) {
    return actionFailure(error, 'Failed to read settings', 'readCashflowSettingsAction');
  }
};
