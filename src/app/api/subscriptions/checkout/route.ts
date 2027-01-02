import { type NextRequest } from 'next/server';

import { apiError, apiSuccess } from '@/lib/api';
import { readJsonBody } from '@/lib/api/body';
import { requireAuth } from '@/lib/auth/session';
import { createCheckout, isBillingEnabled } from '@/lib/billing';
import { ExternalServiceError, UnauthorizedError, ValidationError } from '@/lib/utils/error';
import { checkoutRequestSchema } from '@/lib/validations/billing';

/**
 * `docs/API_CONTRACT.md` §13.3 — starts a self-serve plan upgrade.
 *
 * Returns a handoff object rather than a redirect URL. Stripe Checkout was a
 * hosted page you redirected to; Razorpay Checkout is a modal opened in our own
 * page with a subscription id, so there is nowhere to redirect to and the client
 * needs the id plus the public key to open it.
 */
export const POST = async (request: NextRequest) => {
  try {
    const { user, error } = await requireAuth();
    if (error || !user) throw new UnauthorizedError();

    if (!isBillingEnabled()) {
      throw new ExternalServiceError('Razorpay', 'Billing is not configured');
    }

    const read = await readJsonBody(request);
    if (!read.ok) return read.response;
    const body: unknown = read.body;
    const parsed = checkoutRequestSchema.safeParse(body);
    if (!parsed.success) throw new ValidationError('Invalid checkout request', parsed.error.issues);

    const handoff = await createCheckout(user.id, parsed.data.plan, parsed.data.billingCycle);
    return apiSuccess(handoff);
  } catch (err) {
    return apiError(err);
  }
};
