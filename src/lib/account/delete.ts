import { and, eq, ne } from 'drizzle-orm';

import { db } from '@/lib/db';
import {
  families,
  familyActivityLog,
  familyMembers,
  mcpTokens,
  profiles,
  subscriptions,
} from '@/lib/db/schema';
import { createAdminSupabaseClient } from '@/lib/supabase/admin';
import { logger } from '@/lib/utils/logger';

/**
 * Closing an account: everything this app holds about one person, gone.
 *
 * The order is the whole design, and getting it wrong leaves a login that can still
 * sign in to an account with no data - which is worse than either state, because the
 * next sign-in recreates a profile row and the user believes their history was lost
 * rather than deleted.
 *
 *   1. **Stop the money first.** An active Razorpay subscription is cancelled before
 *      anything is removed, so the customer is not billed again for a service whose
 *      account no longer exists. If the provider refuses, the delete does not happen:
 *      deleting somebody's data while their card keeps getting charged is the one
 *      outcome this function must never produce.
 *   2. **Revoke credentials.** MCP tokens are deleted before the profile row, because
 *      a token whose owner is gone but whose hash is still in the table would keep
 *      authenticating until its expiry.
 *   3. **Resolve the families they own.** A family has other people in it. Deleting
 *      the owner's profile cascades `families` (its FK is `onDelete: cascade`), which
 *      cascades every member row and the whole shared ledger with it. Silently
 *      destroying a relative's transaction history because one person closed their
 *      account is not acceptable, so an owner is refused unless they are the last
 *      member, or unless they explicitly pass `handOverOwnedFamilies` and a successor.
 *   4. **Leave, do not linger.** Families the user merely belongs to get a `removed`
 *      membership row rather than a delete, so the remaining members' activity log
 *      still reads "so-and-so left" instead of a hole.
 *   5. **Delete the auth user, then the profile.** `profiles` has no FK to
 *      `auth.users`, so deleting the profile does not stop the login. Auth is deleted
 *      first with the service-role client; the profile cascade does the rest.
 *
 * What is *not* deleted, and why: nothing. There is no soft-delete tombstone, because
 * a "deleted" account whose rows are still in the database is not a deletion. The
 * audit trail the app keeps about the *app's* behaviour (rate limits, idempotency
 * keys) goes with the cascade, and the MCP audit log is keyed on the user id so it
 * cascades too.
 */

export type DeleteAccountRefusal = {
  code: 'OWNS_SHARED_FAMILY' | 'BILLING_CANCEL_FAILED' | 'AUTH_DELETE_FAILED' | 'NOT_FOUND';
  message: string;
  /** Families that block the delete, when the reason is ownership. */
  blockedFamilies?: { id: string; name: string; memberCount: number }[];
};

export type DeleteAccountResult =
  | { deleted: true; cancelledSubscription: boolean; familiesLeft: number }
  | { deleted: false; refusal: DeleteAccountRefusal };

/**
 * Cancels the provider subscription, if there is one.
 *
 * Returns `true` when nothing needed cancelling, `false` when a cancel was attempted
 * and failed. The caller treats `false` as fatal, because the alternative is billing
 * somebody for an account that no longer exists.
 *
 * Imported lazily so that a deployment with no Razorpay keys - which is every
 * development checkout - does not need the billing module to load at all.
 */
/**
 * A readable message from whatever a provider SDK threw.
 *
 * The Razorpay SDK rejects with a plain object rather than an `Error`, so
 * `error instanceof Error ? error.message : String(error)` produced the literal string
 * `[object Object]` in the log - at the one moment an operator needs to know why a
 * customer's cancellation was refused. The shape it actually throws carries
 * `error.description` and `error.statusCode`; both are read here, and the raw value is
 * serialised as a last resort so nothing is lost.
 */
const describeProviderError = (error: unknown): string => {
  if (error instanceof Error) return error.message;

  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    const description = record.description ?? record.message ?? record.error;
    const status = record.statusCode ?? record.status;

    if (typeof description === 'string' && description.length > 0) {
      return typeof status === 'number' || typeof status === 'string'
        ? `${description} (status ${String(status)})`
        : description;
    }

    try {
      return JSON.stringify(record).slice(0, 500);
    } catch {
      return 'Unserialisable provider error';
    }
  }

  return String(error);
};

const cancelSubscriptionIfAny = async (userId: string): Promise<boolean> => {
  const [row] = await db
    .select({
      providerSubscriptionId: subscriptions.providerSubscriptionId,
      status: subscriptions.status,
      plan: subscriptions.plan,
    })
    .from(subscriptions)
    .where(eq(subscriptions.userId, userId))
    .limit(1);

  if (!row) return true;

  /**
   * Only a paid, live subscription needs cancelling. `free` never had a provider
   * subscription; `cancelled` and `expired` already stopped billing.
   */
  const needsCancel =
    Boolean(row.providerSubscriptionId) &&
    (row.status === 'active' || row.status === 'trialing' || row.status === 'past_due');

  if (!needsCancel) return true;

  try {
    const { getRazorpayClient, isBillingEnabled } = await import('@/lib/billing');

    if (!isBillingEnabled()) {
      /**
       * A paid subscription with no billing credentials configured means the
       * deployment cannot cancel it. Deleting the account anyway would leave the
       * customer being charged by a provider this app can no longer talk to, so this
       * is a refusal rather than a best-effort.
       */
      logger.error('Refusing to delete an account with a live subscription and no billing keys', {
        userId,
      });
      return false;
    }

    const razorpay = getRazorpayClient();
    /** `false` cancels immediately, which is what a closed account needs. */
    await razorpay.subscriptions.cancel(row.providerSubscriptionId as string, false);
    return true;
  } catch (error) {
    logger.error('Could not cancel the subscription while deleting an account', {
      userId,
      providerSubscriptionId: row.providerSubscriptionId,
      error: describeProviderError(error),
    });
    return false;
  }
};

export const deleteUserAccount = async (
  userId: string,
  {
    handOverOwnedFamiliesTo = null,
  }: {
    /**
     * A user id who will become owner of any family this user owns.
     *
     * Required only when the caller owns a family with other active members. Without
     * it, the delete is refused rather than cascading other people's data away.
     */
    handOverOwnedFamiliesTo?: string | null;
  } = {}
): Promise<DeleteAccountResult> => {
  const [profile] = await db
    .select({ id: profiles.id })
    .from(profiles)
    .where(eq(profiles.id, userId))
    .limit(1);

  if (!profile) {
    return {
      deleted: false,
      refusal: { code: 'NOT_FOUND', message: 'No account to delete.' },
    };
  }

  /** ── 1. Billing ─────────────────────────────────────────────────────────── */
  const cancelled = await cancelSubscriptionIfAny(userId);
  if (!cancelled) {
    return {
      deleted: false,
      refusal: {
        code: 'BILLING_CANCEL_FAILED',
        message:
          'Your subscription could not be cancelled, so the account was not deleted. Deleting it now would leave the card being charged. Cancel billing first, then try again.',
      },
    };
  }

  /** ── 2. Families this user owns ─────────────────────────────────────────── */
  const ownedFamilies = await db
    .select({ id: families.id, name: families.name })
    .from(families)
    .where(eq(families.ownerId, userId));

  const blockedFamilies: { id: string; name: string; memberCount: number }[] = [];
  const familiesToHandOver: string[] = [];

  for (const family of ownedFamilies) {
    const others = await db
      .select({ userId: familyMembers.userId })
      .from(familyMembers)
      .where(
        and(
          eq(familyMembers.familyId, family.id),
          eq(familyMembers.status, 'active'),
          ne(familyMembers.userId, userId)
        )
      );

    if (others.length === 0) continue;

    if (!handOverOwnedFamiliesTo) {
      blockedFamilies.push({ id: family.id, name: family.name, memberCount: others.length });
      continue;
    }

    /**
     * The successor has to be an active member of that same family. Handing a family
     * to somebody who is not in it would give a stranger the ledger.
     */
    const successorIsMember = others.some((row) => row.userId === handOverOwnedFamiliesTo);
    if (!successorIsMember) {
      blockedFamilies.push({ id: family.id, name: family.name, memberCount: others.length });
      continue;
    }

    familiesToHandOver.push(family.id);
  }

  if (blockedFamilies.length > 0) {
    return {
      deleted: false,
      refusal: {
        code: 'OWNS_SHARED_FAMILY',
        message:
          'You own a shared family with other people in it. Deleting your account would delete their ledger too. Hand the family to another member first, or ask them to leave.',
        blockedFamilies,
      },
    };
  }

  /** ── 3. Hand over, or record leaving ────────────────────────────────────── */
  for (const familyId of familiesToHandOver) {
    await db.transaction(async (tx) => {
      await tx
        .update(families)
        .set({ ownerId: handOverOwnedFamiliesTo as string, updatedAt: new Date() })
        .where(eq(families.id, familyId));

      await tx
        .update(familyMembers)
        .set({ role: 'owner', updatedAt: new Date() })
        .where(
          and(
            eq(familyMembers.familyId, familyId),
            eq(familyMembers.userId, handOverOwnedFamiliesTo as string)
          )
        );

      await tx.insert(familyActivityLog).values({
        familyId,
        actorId: userId,
        action: 'member_left',
        targetType: 'profile',
        targetId: userId,
        metadata: { reason: 'account_deleted', handedOverTo: handOverOwnedFamiliesTo },
      });
    });
  }

  /** ── 4. Leave the families this user only belongs to ────────────────────── */
  const memberships = await db
    .select({ familyId: familyMembers.familyId })
    .from(familyMembers)
    .where(and(eq(familyMembers.userId, userId), eq(familyMembers.status, 'active')));

  const leftFamilyIds = memberships
    .map((row) => row.familyId)
    .filter((familyId) => !familiesToHandOver.includes(familyId));

  for (const familyId of leftFamilyIds) {
    const [family] = await db
      .select({ ownerId: families.ownerId })
      .from(families)
      .where(eq(families.id, familyId))
      .limit(1);

    /** The owner case was handled above; anything left here is a plain member. */
    if (!family || family.ownerId === userId) continue;

    await db
      .update(familyMembers)
      .set({ status: 'removed', updatedAt: new Date() })
      .where(and(eq(familyMembers.familyId, familyId), eq(familyMembers.userId, userId)));

    await db.insert(familyActivityLog).values({
      familyId,
      actorId: userId,
      action: 'member_left',
      targetType: 'profile',
      targetId: userId,
      metadata: { reason: 'account_deleted' },
    });
  }

  /** ── 5. Revoke credentials before the profile row goes ──────────────────── */
  await db.delete(mcpTokens).where(eq(mcpTokens.userId, userId));

  /**
   * ── 6. Auth, then profile ────────────────────────────────────────────────
   *
   * Auth first. If this fails the account is left intact and the user can try again,
   * which is the recoverable direction. If the profile went first and auth failed, the
   * login would still work and silently recreate an empty account.
   */
  const admin = createAdminSupabaseClient();
  const { error: authError } = await admin.auth.admin.deleteUser(userId);

  if (authError) {
    logger.error('Could not delete the auth user while closing an account', {
      userId,
      error: authError.message,
    });
    return {
      deleted: false,
      refusal: {
        code: 'AUTH_DELETE_FAILED',
        message: `The sign-in record could not be removed (${authError.message}), so nothing was deleted. Try again, or contact support.`,
      },
    };
  }

  /**
   * Everything else goes with this one delete: every table carrying `user_id` has
   * `onDelete: cascade`, and `families` cascades from `owner_id`. The remaining
   * families were handed over or left above, so nothing shared is taken with it.
   */
  await db.delete(profiles).where(eq(profiles.id, userId));

  logger.info('Deleted a user account', {
    userId,
    familiesHandedOver: familiesToHandOver.length,
    familiesLeft: leftFamilyIds.length,
  });

  return {
    deleted: true,
    cancelledSubscription: cancelled,
    familiesLeft: leftFamilyIds.length,
  };
};
