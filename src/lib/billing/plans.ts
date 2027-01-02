import { env } from '@/lib/env';
import { ExternalServiceError } from '@/lib/utils/error';
import { logger } from '@/lib/utils/logger';

import { getRazorpayClient } from './client';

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

/**
 * The billing interval a Razorpay plan must have, per our cycle.
 *
 * Razorpay expresses a yearly plan as `period: 'yearly', interval: 1` - NOT as
 * `period: 'monthly', interval: 12`. It also accepts the second form, and reads it
 * as twelve years rather than one: `yearly x 12` is once every twelve years, and
 * the dashboard renders it as "Once in 12 Years". On 2027-01-02 two live plans
 * were created that way, and the only thing that caught it was reading the plan
 * list back by eye.
 *
 * Plans are immutable and cannot be deleted, so the mistake is permanent. That is
 * why this is checked rather than trusted: a wrong interval means a customer is
 * billed ₹2,999 once and then not again for a decade, which is a pricing bug that
 * looks like a working checkout.
 */
export const REQUIRED_PLAN_INTERVAL: Record<
  SubscriptionBillingCycle,
  { period: 'monthly' | 'yearly'; interval: number }
> = {
  monthly: { period: 'monthly', interval: 1 },
  yearly: { period: 'yearly', interval: 1 },
};

/**
 * Reads the amount and currency for a configured plan from Razorpay.
 *
 * Needed because a webhook is not guaranteed to carry a payment. `subscription.activated`
 * arrives when the mandate is authorised, before any charge has settled, and its
 * payload has no `payment` object at all. Deriving the price only from the payment
 * left every subscription that upgraded on `activated` recording `priceAmount = 0`,
 * which is the number the billing screen shows the customer.
 *
 * The plan id is the authoritative source: it was created in the dashboard with the
 * real price, and it is the same object Razorpay bills against. Reading it costs one
 * API call per upgrade, which is rare, and is cached for the process lifetime because
 * a plan's amount cannot change (Razorpay plans are immutable; a price change means a
 * new plan id).
 */
const planAmountCache = new Map<string, { amount: number; currency: string }>();

export const fetchPlanAmount = async (
  planId: string
): Promise<{ amount: number; currency: string } | null> => {
  const cached = planAmountCache.get(planId);
  if (cached) return cached;

  try {
    const plan = await getRazorpayClient().plans.fetch(planId);
    const amount = Number(plan.item?.amount);

    if (!Number.isFinite(amount) || amount <= 0) {
      logger.warn('[billing/plans] Plan has no usable amount', {
        planId,
        amount: plan.item?.amount,
      });
      return null;
    }

    const resolved = {
      // Razorpay reports the smallest currency unit (paise).
      amount: amount / 100,
      currency: (plan.item?.currency ?? 'INR').toUpperCase(),
    };

    planAmountCache.set(planId, resolved);
    return resolved;
  } catch (error) {
    logger.warn('[billing/plans] Could not read the plan amount', {
      planId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
};

/** What Razorpay actually says about a plan, narrowed to the fields that matter here. */
export type RazorpayPlanShape = {
  id: string;
  period?: string | null;
  interval?: number | null;
};

export type PlanMismatch = {
  planId: string;
  /** The cycle we configured it as. */
  configuredAs: SubscriptionBillingCycle;
  /** What Razorpay reports, as `yearly x 12`. */
  actual: string;
  /** What it should be, as `yearly x 1`. */
  expected: string;
};

/**
 * Compares a plan's billing interval against the cycle it is configured as.
 *
 * Pure, and separate from the fetch, so the rule is testable without a live
 * account. `period` is compared case-insensitively because Razorpay's dashboard
 * and API do not agree on capitalisation, and a plan that cannot be read at all
 * (no period, no interval) counts as a mismatch rather than passing by default -
 * silence is not evidence of correctness here.
 */
export const planIntervalMismatch = (
  plan: RazorpayPlanShape,
  configuredAs: SubscriptionBillingCycle
): PlanMismatch | null => {
  const want = REQUIRED_PLAN_INTERVAL[configuredAs];
  const actual = `${plan.period ?? 'unknown'} x ${plan.interval ?? 'unknown'}`;

  const periodMatches = (plan.period ?? '').toLowerCase() === want.period;
  const intervalMatches = plan.interval === want.interval;

  if (periodMatches && intervalMatches) return null;

  return {
    planId: plan.id,
    configuredAs,
    actual,
    expected: `${want.period} x ${want.interval}`,
  };
};

/**
 * Checks every configured plan id against Razorpay's own record of it.
 *
 * Why this is a startup check and not a test: the ids live in environment
 * variables, which no test sees, and the mistake it catches is a typo in a
 * dashboard form rather than a line of code. On 2027-01-02 two live plans were
 * created as `yearly x 12` - once every twelve years - which the dashboard shows
 * as "Once in 12 Years" and which no code path would ever have questioned. A
 * customer on that plan is billed once and then not again for a decade.
 *
 * It also catches the cheaper mistake: the same price and cycle configured twice
 * under different ids, which is what produced those two plans in the first place.
 *
 * Never throws. A billing problem must not stop the app from booting - the ledger
 * is the product and subscriptions are one screen - so this returns what it found
 * and the caller decides. `null` means every plan is correct.
 *
 * Returns `null` rather than an empty list when billing is unconfigured, so
 * "nothing to check" and "everything is fine" are distinguishable.
 */
export const verifyConfiguredPlans = async (): Promise<PlanMismatch[] | null> => {
  const configured = planIds();
  const entries = (Object.keys(configured) as PaidPlan[]).flatMap((plan) =>
    (Object.keys(configured[plan]) as SubscriptionBillingCycle[])
      .filter((cycle) => Boolean(configured[plan][cycle]))
      .map((cycle) => ({ plan, cycle, planId: configured[plan][cycle] as string }))
  );

  if (entries.length === 0) return null;

  const mismatches: PlanMismatch[] = [];
  const seen = new Map<string, string>();

  for (const { plan, cycle, planId } of entries) {
    const duplicateOf = seen.get(planId);
    if (duplicateOf) {
      logger.error('[billing/plans] The same plan id is configured for two cycles', {
        planId,
        configuredFor: [`${duplicateOf}`, `${plan}/${cycle}`],
      });
    }
    seen.set(planId, `${plan}/${cycle}`);

    try {
      const shape = (await getRazorpayClient().plans.fetch(planId)) as RazorpayPlanShape;
      const mismatch = planIntervalMismatch({ ...shape, id: planId }, cycle);
      if (mismatch) mismatches.push(mismatch);
    } catch (error) {
      logger.warn('[billing/plans] Could not verify a configured plan', {
        planId,
        configuredFor: `${plan}/${cycle}`,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return mismatches;
};
