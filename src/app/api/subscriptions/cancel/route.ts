import { apiError, apiSuccess } from '@/lib/api';
import { requireAuth } from '@/lib/auth/session';
import { getOrCreateSubscription, getRazorpayClient, isBillingEnabled } from '@/lib/billing';
import { setCancelAtPeriodEnd } from '@/lib/billing/subscriptions';
import { ExternalServiceError, UnauthorizedError, ValidationError } from '@/lib/utils/error';

/**
 * `docs/API_CONTRACT.md` §13.5 — stops future renewals, keeps access to the end of
 * the paid period.
 *
 * Razorpay's `cancel(id, cancelAtCycleEnd)` takes a positional flag, not a body:
 * `true` schedules cancellation for the end of the current cycle, `false` cancels
 * now and is pro-rated by nobody. We always pass `true` because the customer has
 * already paid for the current period and taking it away immediately would be
 * taking money for a service not delivered.
 *
 * Razorpay first, local row second. The same ordering as the Stripe version and for
 * the same reason: if Razorpay refuses (an expired subscription, for instance) the
 * local row must not claim a cancellation that will never happen.
 */
export const POST = async () => {
  try {
    const { user, error } = await requireAuth();
    if (error || !user) throw new UnauthorizedError();

    if (!isBillingEnabled()) {
      throw new ExternalServiceError('Razorpay', 'Billing is not configured');
    }

    const existing = await getOrCreateSubscription(user.id);
    if (!existing.providerSubscriptionId) {
      throw new ValidationError('No active paid subscription to cancel');
    }

    const razorpay = getRazorpayClient();

    try {
      await razorpay.subscriptions.cancel(existing.providerSubscriptionId, true);
    } catch (cause) {
      /**
       * Razorpay rejects a cancel on a subscription that is already cancelled,
       * expired or completed. That is not a server fault and it is not something
       * the customer can fix by retrying, so it is reported as a validation error
       * with Razorpay's own description rather than a 502.
       */
      throw new ValidationError(
        `Razorpay refused the cancellation: ${cause instanceof Error ? cause.message : String(cause)}`
      );
    }

    const subscription = await setCancelAtPeriodEnd(user.id, true);

    return apiSuccess({
      id: subscription.id,
      plan: subscription.plan,
      status: subscription.status,
      cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
      currentPeriodEnd: subscription.currentPeriodEnd,
    });
  } catch (err) {
    return apiError(err);
  }
};
