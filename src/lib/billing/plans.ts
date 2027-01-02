import { env } from '@/lib/env';
import { ExternalServiceError } from '@/lib/utils/error';

import type { SubscriptionBillingCycle, SubscriptionPlan } from '@/lib/db/schema/subscriptions';

export * from './plan-display';

/**
 * Plans purchasable without a sales conversation. `enterprise` is excluded and the
 * UI routes it to email instead, so there is no plan id to look up.
 */
export type PaidPlan = Exclude<SubscriptionPlan, 'free' | 'enterprise'>;

type PlanIdsByCycle = Record<SubscriptionBillingCycle, string | undefined>;

/**
 * Razorpay plans are created once in the dashboard and referenced by id, so the
 * configuration here is four plan ids rather than four prices.
 *
 * Read lazily rather than at module scope. `env` is a getter object, but building
 * this map eagerly means importing `lib/billing` during `next build` evaluates
 * four env reads for a feature the build never exercises. It also makes the
 * "not configured" case a per-call error instead of a module-load crash.
 */
const planIds = (): Record<PaidPlan, PlanIdsByCycle> => ({
  pro: {
    monthly: env.RAZORPAY_PLAN_PRO_MONTHLY,
    yearly: env.RAZORPAY_PLAN_PRO_YEARLY,
  },
  family: {
    monthly: env.RAZORPAY_PLAN_FAMILY_MONTHLY,
    yearly: env.RAZORPAY_PLAN_FAMILY_YEARLY,
  },
});

export const getRazorpayPlanId = (
  plan: PaidPlan,
  billingCycle: SubscriptionBillingCycle
): string => {
  const planId = planIds()[plan][billingCycle];

  if (!planId) {
    throw new ExternalServiceError(
      'Razorpay',
      `No Razorpay plan is configured for ${plan}/${billingCycle}. Set the matching RAZORPAY_PLAN_* env var.`
    );
  }

  return planId;
};

/**
 * Reverse lookup: a Razorpay plan id back to our plan and cycle.
 *
 * Needed because a webhook carries `plan_id` and nothing else that identifies
 * which of our plans it belongs to. Returning `null` rather than throwing is
 * deliberate — the webhook handler logs and ignores an unknown plan instead of
 * returning a 500 to Razorpay, which would make Razorpay retry an event we can
 * never process.
 */
export const resolvePlanFromRazorpayPlanId = (
  planId: string
): { plan: PaidPlan; billingCycle: SubscriptionBillingCycle } | null => {
  const configured = planIds();

  for (const plan of Object.keys(configured) as PaidPlan[]) {
    for (const billingCycle of Object.keys(configured[plan]) as SubscriptionBillingCycle[]) {
      if (configured[plan][billingCycle] === planId) return { plan, billingCycle };
    }
  }

  return null;
};

/**
 * How many billing cycles a subscription runs for before Razorpay stops charging.
 *
 * Razorpay requires a bounded subscription: `total_count` (cycles) or `end_at`,
 * never both. There is no "until cancelled" option, so a long horizon is used and
 * cancellation is how a user actually stops paying.
 *
 * Ten years. The ceiling exists so an abandoned subscription cannot bill forever
 * after the customer has walked away, and ten years is longer than any plausible
 * customer lifetime for a personal finance app while staying well inside
 * Razorpay's 100-year maximum.
 */
export const TOTAL_BILLING_CYCLES: Record<SubscriptionBillingCycle, number> = {
  monthly: 120,
  yearly: 10,
};
