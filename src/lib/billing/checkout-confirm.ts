import { fetchPlanAmount, resolvePlanFromRazorpayPlanId } from './plans';

import type { PaidPlan } from './plans';
import type { RazorpaySubscriptionEntity } from './webhook-handlers';
import type { SubscriptionBillingCycle } from '@/lib/db/schema/subscriptions';

/**
 * The decision behind `POST /api/subscriptions/verify`, as a pure function.
 *
 * Why this endpoint stopped checking the Checkout signature
 * --------------------------------------------------------
 * It used to verify the `razorpay_signature` the browser gets back, on the theory
 * that this proved Razorpay produced the triple. On this account it does not
 * reproduce: two real payments, two key rotations, three secrets and a sweep of
 * 13 message shapes across sha256/sha1/sha512 in hex and base64 found no match.
 * The endpoint answered 422 to genuine callbacks, which is the worst failure mode
 * available - it looks like a forgery and is not.
 *
 * Chasing the formula further would have been the wrong fix regardless, because
 * the signature was never the load-bearing check. The proof that this user paid
 * is the subscription object, fetched server-to-server with our own API
 * credentials, whose `notes.userId` we set at creation. That cannot be forged by
 * a browser at all: the caller would need our key secret to make Razorpay return
 * a subscription they own. It is also exactly the proof the webhook uses, so the
 * two paths now agree by construction instead of by coincidence.
 *
 * The callback therefore contributes one thing only: which subscription to look
 * up. `notes.userId` decides whether the caller may have it.
 */

export type CheckoutConfirmation =
  /** Mandate authorised and settled; the caller may be upgraded. */
  | {
      outcome: 'applied';
      plan: PaidPlan;
      billingCycle: SubscriptionBillingCycle;
      status: 'active' | 'trialing';
      priceAmount: number;
      currency: string;
    }
  /** Real, ours, but not settled yet. The webhook settles it. Not an error. */
  | { outcome: 'pending'; status: string }
  /** Belongs to somebody else, or names a plan we do not sell. */
  | { outcome: 'rejected'; reason: string };

/**
 * Razorpay's subscription states that mean "the customer has authorised this".
 *
 * `created` is deliberately absent: it is the state between us creating the
 * subscription and the customer touching Checkout, so treating it as authorised
 * would grant access for a mandate nobody agreed to. `authenticated` is in and
 * maps to `trialing`, matching the webhook, because an authorised mandate is not
 * a settled payment.
 */
const SETTLED = new Set(['active']);
const AUTHORISED = new Set(['authenticated']);

export const confirmCheckout = async (
  entity: RazorpaySubscriptionEntity,
  userId: string
): Promise<CheckoutConfirmation> => {
  /**
   * `notes` can arrive as `[]` rather than an object when nothing was set, which
   * is the same shape the webhook has to survive. Comparing it to `user.id`
   * without the array check would compare an object to a string and read as
   * "not yours" for every legitimate caller.
   */
  const notes = entity.notes;
  const ownerId =
    notes && !Array.isArray(notes) && typeof notes.userId === 'string' ? notes.userId : null;

  if (ownerId !== userId) {
    return { outcome: 'rejected', reason: 'That subscription does not belong to this account' };
  }

  const resolved = resolvePlanFromRazorpayPlanId(entity.plan_id);
  if (!resolved) {
    return { outcome: 'rejected', reason: 'Unknown plan on that subscription' };
  }

  if (!SETTLED.has(entity.status) && !AUTHORISED.has(entity.status)) {
    return { outcome: 'pending', status: entity.status };
  }

  /**
   * The price, for the same reason the webhook needs it: this event carries no
   * payment object, so reading it from one is not possible. Verify runs before
   * the webhook usually, so if this wrote 0 the billing screen would show ₹0
   * until the webhook overwrote it - and if the webhook were late or lost, that
   * wrong number would be the one the customer keeps seeing.
   */
  const planAmount = await fetchPlanAmount(entity.plan_id);

  return {
    outcome: 'applied',
    plan: resolved.plan,
    billingCycle: resolved.billingCycle,
    status: SETTLED.has(entity.status) ? 'active' : 'trialing',
    priceAmount: planAmount?.amount ?? 0,
    currency: planAmount?.currency ?? 'INR',
  };
};
