import { apiError, apiSuccess } from '@/lib/api';
import { requireAuth } from '@/lib/auth/session';
import { isBillingEnabled, listInvoices } from '@/lib/billing';
import { ExternalServiceError, UnauthorizedError } from '@/lib/utils/error';

/**
 * `docs/API_CONTRACT.md` §13.4 — the caller's past invoices.
 *
 * This replaces `POST /portal`, which returned a Stripe Customer Portal URL.
 * Razorpay has no customer-facing portal: the dashboard is the merchant's, and
 * Checkout is a modal rather than an account page. Rather than return a link that
 * does not exist, the route now serves the data the portal was there for.
 *
 * The path and the method changed along with it. `/portal` returning a list of
 * invoices would be a route whose name lies about what it does, and `GET` is what
 * a read is; `POST` only made sense for "create a session".
 */
export const GET = async () => {
  try {
    const { user, error } = await requireAuth();
    if (error || !user) throw new UnauthorizedError();

    if (!isBillingEnabled()) {
      throw new ExternalServiceError('Razorpay', 'Billing is not configured');
    }

    return apiSuccess({ invoices: await listInvoices(user.id) });
  } catch (err) {
    return apiError(err);
  }
};
