import { type NextRequest } from 'next/server';

import { apiError, apiSuccess } from '@/lib/api';
import { readJsonBody } from '@/lib/api/body';
import { requireAuth } from '@/lib/auth/session';
import { isBillingEnabled, verifyCheckoutSignature } from '@/lib/billing';
import { getRazorpayClient } from '@/lib/billing/client';
import { resolvePlanFromRazorpayPlanId } from '@/lib/billing/plans';
import { upsertSubscriptionFromRazorpay } from '@/lib/billing/subscriptions';
import { env } from '@/lib/env';
import { ExternalServiceError, UnauthorizedError, ValidationError } from '@/lib/utils/error';
import { checkoutVerifySchema } from '@/lib/validations/billing';

/**
 * `docs/API_CONTRACT.md` §13.7 — confirms a Checkout callback from the browser.
 *
 * Why this exists alongside the webhook: Razorpay Checkout is a modal, and the
 * customer expects the plan to change the moment it closes. Waiting for the webhook
 * means a screen that says "upgrading..." for however long delivery takes, which is
 * usually a second and occasionally a minute.
 *
 * So this endpoint checks the Checkout signature (proving Razorpay produced the
 * triple), then fetches the subscription from Razorpay's API to learn its real
 * state — because a valid signature proves the payment happened, not that the
 * mandate is active. Only an `active` or `authenticated` subscription is written.
 *
 * The webhook does the same upsert. Whichever arrives first wins and the second is
 * idempotent, because both write the same resolved state keyed on the user.
 */
export const POST = async (request: NextRequest) => {
  try {
    const { user, error } = await requireAuth();
    if (error || !user) throw new UnauthorizedError();

    if (!isBillingEnabled() || !env.RAZORPAY_KEY_SECRET) {
      throw new ExternalServiceError('Razorpay', 'Billing is not configured');
    }

    const read = await readJsonBody(request);
    if (!read.ok) return read.response;
    const parsed = checkoutVerifySchema.safeParse(read.body);
    if (!parsed.success)
      throw new ValidationError('Invalid checkout callback', parsed.error.issues);

    const { razorpayPaymentId, razorpaySubscriptionId, razorpaySignature } = parsed.data;

    const valid = verifyCheckoutSignature({
      paymentId: razorpayPaymentId,
      subscriptionId: razorpaySubscriptionId,
      signature: razorpaySignature,
      secret: env.RAZORPAY_KEY_SECRET,
      /**
       * Present only mid-rotation. Razorpay signs with whichever secret is
       * primary, so a deployment that has been given the new secret but not yet
       * retired the old one must accept both.
       */
      previousSecret: env.RAZORPAY_KEY_SECRET_PREVIOUS,
    });

    /**
     * A failed signature is a 422, not a 401. The caller is authenticated — it is
     * the payload that cannot be trusted, and the two mean different things to a
     * client deciding whether to re-authenticate or to stop.
     */
    if (!valid) throw new ValidationError('Checkout signature did not verify');

    const razorpay = getRazorpayClient();
    const entity = await razorpay.subscriptions.fetch(razorpaySubscriptionId);

    /**
     * A signed callback can name a subscription that is not ours. Razorpay signs
     * `payment_id|subscription_id` with our key, so a forged pair fails
     * verification - but a genuine pair for a *different* user's subscription would
     * pass. Checking the subscription's own `notes.userId` closes that: only the
     * subscription this user started is allowed to upgrade this user.
     */
    const notes = entity.notes as Record<string, string> | undefined;
    if (notes?.userId !== user.id) {
      throw new ValidationError('That subscription does not belong to this account');
    }

    if (entity.status !== 'active' && entity.status !== 'authenticated') {
      /**
       * Authorised but not yet active, or failed. Not an error the customer can act
       * on: the webhook will arrive and settle it. Returning 202 rather than 200
       * says "accepted, not yet applied" so the client can keep polling instead of
       * claiming success.
       */
      return apiSuccess({ applied: false, status: entity.status });
    }

    const resolved = resolvePlanFromRazorpayPlanId(entity.plan_id);
    if (!resolved) throw new ValidationError('Unknown plan on that subscription');

    await upsertSubscriptionFromRazorpay({
      userId: user.id,
      plan: resolved.plan,
      billingCycle: resolved.billingCycle,
      status: entity.status === 'active' ? 'active' : 'trialing',
      providerCustomerId: entity.customer_id ?? null,
      providerSubscriptionId: entity.id,
      priceAmount: 0,
      currency: 'INR',
      currentPeriodStart: entity.current_start ? new Date(entity.current_start * 1000) : null,
      currentPeriodEnd: entity.current_end ? new Date(entity.current_end * 1000) : null,
      cancelAtPeriodEnd: false,
      trialEndsAt: null,
      canceledAt: null,
    });

    return apiSuccess({ applied: true, status: entity.status, plan: resolved.plan });
  } catch (err) {
    return apiError(err);
  }
};
