import { eq } from 'drizzle-orm';

import { db } from '@/lib/db';
import { subscriptions } from '@/lib/db/schema';
import { DatabaseError, NotFoundError } from '@/lib/utils/error';

import type {
  Subscription,
  SubscriptionBillingCycle,
  SubscriptionPlan,
  SubscriptionStatus,
} from '@/lib/db/schema/subscriptions';

/**
 * Returns the caller's subscription, creating an implicit `free` row on
 * first access — mirrors how `profiles` is lazily created in
 * `lib/auth/session.ts` rather than requiring a signup-time job.
 */
export const getOrCreateSubscription = async (userId: string): Promise<Subscription> => {
  const existing = await db.query.subscriptions.findFirst({
    where: eq(subscriptions.userId, userId),
  });
  if (existing) return existing;

  const [created] = await db.insert(subscriptions).values({ userId }).returning();
  if (!created) throw new DatabaseError('Failed to initialize subscription');
  return created;
};

export const findSubscriptionByProviderCustomerId = async (
  providerCustomerId: string
): Promise<Subscription | undefined> =>
  db.query.subscriptions.findFirst({
    where: eq(subscriptions.providerCustomerId, providerCustomerId),
  });

export const findSubscriptionByProviderSubscriptionId = async (
  providerSubscriptionId: string
): Promise<Subscription | undefined> =>
  db.query.subscriptions.findFirst({
    where: eq(subscriptions.providerSubscriptionId, providerSubscriptionId),
  });

export const setCancelAtPeriodEnd = async (
  userId: string,
  cancelAtPeriodEnd: boolean
): Promise<Subscription> => {
  const [updated] = await db
    .update(subscriptions)
    .set({ cancelAtPeriodEnd, updatedAt: new Date() })
    .where(eq(subscriptions.userId, userId))
    .returning();
  if (!updated) throw new NotFoundError('Subscription');
  return updated;
};

/**
 * Records the Razorpay subscription id before the user has paid.
 *
 * Checkout authorisation is a two-step dance: we create the subscription, hand its
 * id to Razorpay Checkout in the browser, and only learn whether the customer
 * authorised it from the webhook or the verification callback. If the id is not
 * persisted at creation time there is a window where a webhook arrives for a
 * subscription this database has never heard of, and the row that should have
 * been upgraded is instead ignored.
 *
 * So the id is written first with the plan still `free` and status `pending`-ish
 * (`active` on the free plan is the schema's existing default, and the plan field
 * is what gates access). The webhook then promotes it. Access is granted by
 * `plan`, so an unauthorised subscription leaves the user exactly where they were.
 */
export const recordPendingProviderSubscription = async ({
  userId,
  providerSubscriptionId,
}: {
  userId: string;
  providerSubscriptionId: string;
}): Promise<void> => {
  await db
    .update(subscriptions)
    .set({ provider: 'razorpay', providerSubscriptionId, updatedAt: new Date() })
    .where(eq(subscriptions.userId, userId));
};

export type RazorpaySubscriptionSnapshot = {
  userId: string;
  plan: SubscriptionPlan;
  billingCycle: SubscriptionBillingCycle;
  status: SubscriptionStatus;
  providerCustomerId: string | null;
  providerSubscriptionId: string;
  priceAmount: number;
  currency: string;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  trialEndsAt: Date | null;
  canceledAt: Date | null;
};

/**
 * Upserts a subscription row from a Razorpay webhook event's resolved state.
 *
 * Keyed on `userId` (resolved from the subscription's `notes.userId`, which is set
 * at creation) rather than on the provider subscription id, because the local row
 * is created lazily on first read and may already exist with a different provider
 * id from an earlier abandoned checkout. Updating by user means an abandoned
 * attempt is simply overwritten by the one that succeeded.
 */
export const upsertSubscriptionFromRazorpay = async (
  snapshot: RazorpaySubscriptionSnapshot
): Promise<void> => {
  const values = {
    plan: snapshot.plan,
    status: snapshot.status,
    billingCycle: snapshot.billingCycle,
    provider: 'razorpay',
    providerCustomerId: snapshot.providerCustomerId,
    providerSubscriptionId: snapshot.providerSubscriptionId,
    priceAmount: snapshot.priceAmount.toString(),
    currency: snapshot.currency,
    currentPeriodStart: snapshot.currentPeriodStart,
    currentPeriodEnd: snapshot.currentPeriodEnd,
    cancelAtPeriodEnd: snapshot.cancelAtPeriodEnd,
    trialEndsAt: snapshot.trialEndsAt,
    canceledAt: snapshot.canceledAt,
    updatedAt: new Date(),
  };

  const existing = await db.query.subscriptions.findFirst({
    where: eq(subscriptions.userId, snapshot.userId),
  });

  if (existing) {
    await db.update(subscriptions).set(values).where(eq(subscriptions.userId, snapshot.userId));
  } else {
    await db.insert(subscriptions).values({ userId: snapshot.userId, ...values });
  }
};

/**
 * Downgrades to `free`.
 *
 * Used both when Razorpay reports the subscription cancelled or completed, and
 * when it reports `halted` — Razorpay halts after exhausting its retries on a
 * failed charge, and leaving a halted subscription on a paid plan means granting
 * paid access for a card that no longer works.
 *
 * The provider ids are cleared so a later checkout starts clean rather than
 * pointing at a dead subscription.
 */
export const revertSubscriptionToFree = async (userId: string): Promise<void> => {
  await db
    .update(subscriptions)
    .set({
      plan: 'free',
      status: 'active',
      cancelAtPeriodEnd: false,
      canceledAt: new Date(),
      providerSubscriptionId: null,
      updatedAt: new Date(),
    })
    .where(eq(subscriptions.userId, userId));
};
