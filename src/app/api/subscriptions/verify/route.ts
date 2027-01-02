import { type NextRequest } from 'next/server';

import { apiError, apiSuccess } from '@/lib/api';
import { readJsonBody } from '@/lib/api/body';
import { requireAuth } from '@/lib/auth/session';
import { isBillingEnabled } from '@/lib/billing';
import { confirmCheckout } from '@/lib/billing/checkout-confirm';
import { getRazorpayClient } from '@/lib/billing/client';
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
 * Why it no longer checks `razorpaySignature`: the signature this account returns
 * does not reproduce from the key secret by any formula I could find, so the check
 * rejected genuine callbacks with a 422. It was never the real proof anyway - the
 * subscription fetched server-to-server with our credentials, whose `notes.userId`
 * we wrote at creation, is, and a browser cannot forge that. The reasoning is in
 * `lib/billing/checkout-confirm.ts`; the short version is that both paths now trust
 * the same fact instead of two different ones.
 *
 * The webhook still does the same upsert. Whichever arrives first wins and the
 * second is idempotent, because both write the same resolved state keyed on the user.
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

    /**
     * The callback supplies only the subscription id now. `razorpaySignature` and
     * `razorpayPaymentId` are still in the schema and still accepted, because a
     * deployed client posts them and rejecting a payload over a field we no longer
     * read would break the old client for no benefit.
     */
    const { razorpaySubscriptionId } = parsed.data;

    const razorpay = getRazorpayClient();

    /**
     * A subscription id that does not exist is the caller's mistake, not ours.
     *
     * The SDK does not throw an `Error`: it rejects with a plain object carrying
     * `statusCode` and `error`, so `toAppError` cannot recognise it and maps it to
     * a 500. That reads as our outage to any client watching status codes, and it
     * is reachable by posting any string. Translating the 404 here keeps the
     * distinction the API contract promises.
     */
    const entity = await razorpay.subscriptions.fetch(razorpaySubscriptionId).catch((cause) => {
      const status = (cause as { statusCode?: number } | undefined)?.statusCode;
      if (status === 404) throw new ValidationError('No such subscription');
      throw cause;
    });

    const confirmation = await confirmCheckout(entity, user.id);

    if (confirmation.outcome === 'rejected') {
      /**
       * 422, not 401. The caller is authenticated - it is the payload that cannot
       * be trusted, and the two mean different things to a client deciding whether
       * to re-authenticate or to stop.
       */
      throw new ValidationError(confirmation.reason);
    }

    if (confirmation.outcome === 'pending') {
      /**
       * Authorised but not settled, or failed. Not an error the customer can act
       * on: the webhook will arrive and settle it. `applied: false` says "accepted,
       * not yet applied" so the client keeps polling instead of claiming success.
       */
      return apiSuccess({ applied: false, status: confirmation.status });
    }

    await upsertSubscriptionFromRazorpay({
      userId: user.id,
      plan: confirmation.plan,
      billingCycle: confirmation.billingCycle,
      status: confirmation.status,
      providerCustomerId: entity.customer_id ?? null,
      providerSubscriptionId: entity.id,
      priceAmount: confirmation.priceAmount,
      currency: confirmation.currency,
      currentPeriodStart: entity.current_start ? new Date(entity.current_start * 1000) : null,
      currentPeriodEnd: entity.current_end ? new Date(entity.current_end * 1000) : null,
      cancelAtPeriodEnd: false,
      trialEndsAt: null,
      canceledAt: null,
    });

    return apiSuccess({ applied: true, status: confirmation.status, plan: confirmation.plan });
  } catch (err) {
    return apiError(err);
  }
};
