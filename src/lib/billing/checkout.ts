import { eq } from 'drizzle-orm';

import { db } from '@/lib/db';
import { profiles } from '@/lib/db/schema';
import { env } from '@/lib/env';
import { ExternalServiceError, ValidationError } from '@/lib/utils/error';

import { getRazorpayClient } from './client';
import { TOTAL_BILLING_CYCLES, getRazorpayPlanId, type PaidPlan } from './plans';
import { getOrCreateSubscription, recordPendingProviderSubscription } from './subscriptions';

import type { SubscriptionBillingCycle } from '@/lib/db/schema/subscriptions';

export type CheckoutHandoff = {
  /**
   * The Razorpay subscription this checkout authorises. The browser hands this to
   * Razorpay Checkout, which is a modal on our page rather than a redirect — the
   * customer never leaves the app, so there is no success URL for Razorpay to
   * send them back to.
   */
  providerSubscriptionId: string;
  /** Public key id Checkout is constructed with. Safe to expose; the secret is not. */
  keyId: string;
  /** Prefilled in the Checkout modal so the customer does not retype it. */
  prefill: { name: string | null; email: string | null };
};

/**
 * Starts a self-serve plan upgrade.
 *
 * Unlike Stripe Checkout, Razorpay has no hosted page that takes a price and
 * redirects back. The flow is:
 *
 *   1. create a Subscription against a pre-created Plan (this function),
 *   2. open Razorpay Checkout in the browser with that subscription id, where the
 *      customer authorises the mandate,
 *   3. Checkout hands back `razorpay_payment_id` / `razorpay_subscription_id` /
 *      `razorpay_signature`; the subscription id names what to fetch and the
 *      server confirms ownership from `notes.userId` (see `checkout-confirm.ts`), and
 *   4. the webhook is what actually grants access.
 *
 * Step 3 exists because the browser needs an answer immediately, and step 4 exists
 * because the browser's answer cannot be trusted on its own: a customer who closes
 * the tab after authorising still paid, and only the webhook knows. Both paths run
 * the same verification-then-upgrade logic, so whichever arrives first wins and the
 * second is a no-op.
 *
 * The provider subscription id is persisted before the browser sees it. If the
 * customer abandons the modal, the row keeps the id and stays on `free` — access is
 * granted by `plan`, so an unauthorised subscription grants nothing.
 */
export const createCheckout = async (
  userId: string,
  plan: PaidPlan,
  billingCycle: SubscriptionBillingCycle
): Promise<CheckoutHandoff> => {
  const razorpay = getRazorpayClient();
  const planId = getRazorpayPlanId(plan, billingCycle);

  const [subscription, profile] = await Promise.all([
    getOrCreateSubscription(userId),
    db.query.profiles.findFirst({ where: eq(profiles.id, userId) }),
  ]);

  if (subscription.plan === plan && subscription.status === 'active') {
    throw new ValidationError(`You are already on the ${plan} plan`);
  }

  /**
   * `notes.userId` is the only durable link between a Razorpay subscription and
   * our user. Razorpay has no concept of our ids, and the webhook payload carries
   * `notes` back verbatim, so this is where the mapping lives. Without it a webhook
   * cannot be attributed to anybody.
   */
  const created = await razorpay.subscriptions.create({
    plan_id: planId,
    total_count: TOTAL_BILLING_CYCLES[billingCycle],
    quantity: 1,
    customer_notify: true,
    notes: { userId, plan, billingCycle },
  });

  await recordPendingProviderSubscription({
    userId,
    providerSubscriptionId: created.id,
  });

  const keyId = env.NEXT_PUBLIC_RAZORPAY_KEY_ID ?? env.RAZORPAY_KEY_ID;
  if (!keyId) {
    throw new ExternalServiceError(
      'Razorpay',
      'NEXT_PUBLIC_RAZORPAY_KEY_ID is not set, so Checkout cannot be constructed.'
    );
  }

  return {
    providerSubscriptionId: created.id,
    keyId,
    prefill: { name: profile?.fullName ?? null, email: profile?.email ?? null },
  };
};
