import { apiError, apiSuccess } from '@/lib/api';
import { requireAuth } from '@/lib/auth/session';
import { getOrCreateSubscription, isBillingEnabled } from '@/lib/billing';
import { UnauthorizedError } from '@/lib/utils/error';

/** Per `docs/API_CONTRACT.md` §13.1 — provider fields are server-only and intentionally omitted. */
export const GET = async () => {
  try {
    const { user, error } = await requireAuth();
    if (error || !user) throw new UnauthorizedError();

    const subscription = await getOrCreateSubscription(user.id);

    return apiSuccess({
      id: subscription.id,
      userId: subscription.userId,
      familyId: subscription.familyId,
      plan: subscription.plan,
      status: subscription.status,
      billingCycle: subscription.billingCycle,
      priceAmount: Number(subscription.priceAmount),
      currency: subscription.currency,
      currentPeriodStart: subscription.currentPeriodStart,
      currentPeriodEnd: subscription.currentPeriodEnd,
      cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
      trialEndsAt: subscription.trialEndsAt,
      canceledAt: subscription.canceledAt,
      /**
       * Whether a plan can actually be bought right now.
       *
       * Without this the screen renders four Upgrade buttons that each fail with
       * "Razorpay: Billing is not configured" - an internal string, shown as a
       * toast, on a button that should not have been offered. Production ran in
       * exactly that state on 2027-01-02: the code shipped, the keys were never
       * set, and nothing in the UI could tell.
       *
       * A deployment fact rather than a user fact, which is why it lives on this
       * response: the screen already fetches it, and a separate endpoint would be
       * a second round trip to learn something that cannot change per user.
       */
      billingEnabled: isBillingEnabled(),
    });
  } catch (err) {
    return apiError(err);
  }
};
