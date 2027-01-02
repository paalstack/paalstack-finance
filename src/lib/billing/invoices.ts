import { ExternalServiceError, ValidationError } from '@/lib/utils/error';

import { getRazorpayClient } from './client';
import { getOrCreateSubscription } from './subscriptions';

export type BillingInvoice = {
  id: string;
  number: string | null;
  status: string;
  amount: number;
  currency: string;
  issuedAt: string | null;
  paidAt: string | null;
  /** Razorpay's own hosted invoice page, where the customer can download the PDF. */
  shortUrl: string | null;
};

/**
 * Razorpay's smallest-unit amount to a currency amount, tolerating the string form.
 *
 * A non-finite result becomes 0 rather than `NaN`: an invoice whose amount cannot
 * be parsed is still a real invoice, and showing `₹0` next to it is less wrong than
 * showing `₹NaN` or throwing the whole list away.
 */
const toMajorUnits = (amount: number | string | undefined): number => {
  const parsed = Number(amount ?? 0);
  return Number.isFinite(parsed) ? parsed / 100 : 0;
};

/**
 * The customer's past invoices, for the billing screen.
 *
 * This replaces what Stripe's Customer Portal used to do. Razorpay has no hosted
 * portal for a merchant's customers — no equivalent of `billing.stripe.com`, where
 * the customer manages their card and downloads invoices. Checkout is a one-time
 * modal, and the dashboard where invoices live is the merchant's, not the
 * customer's.
 *
 * So the portal link cannot survive the migration. Rather than fake it, the
 * endpoint returns the invoice list and the UI renders it. Each invoice carries
 * Razorpay's `short_url`, which is a customer-facing page they can open to download
 * the PDF, so the useful part of a portal is still reachable.
 *
 * Payment-method management is genuinely gone: changing the card on a live mandate
 * needs Razorpay's own flows, which are dashboard-side or a separate integration.
 * That is recorded as a gap in the docs rather than papered over.
 */
export const listInvoices = async (userId: string): Promise<BillingInvoice[]> => {
  const subscription = await getOrCreateSubscription(userId);

  if (!subscription.providerSubscriptionId) {
    throw new ValidationError('No billing account yet — subscribe to a paid plan first.');
  }

  const razorpay = getRazorpayClient();

  try {
    const response = await razorpay.invoices.all({
      subscription_id: subscription.providerSubscriptionId,
      count: 50,
    });

    return response.items.map((invoice) => ({
      id: invoice.id,
      number: invoice.invoice_number ?? null,
      /**
       * The SDK types `status` and `amount` as optional even though Razorpay
       * always sends both. Defaulting rather than asserting: an invoice with no
       * status reads as `issued` (the honest reading of "we have no confirmation"),
       * and a missing amount is 0 rather than NaN, which would render as `₹NaN` on
       * the billing screen.
       */
      status: invoice.status ?? 'issued',
      /**
       * Razorpay amounts are in the smallest currency unit (paise for INR), and the
       * SDK types the field as `number | string` because some endpoints return it
       * as a string. `Number()` handles both; dividing a string by 100 would coerce
       * silently in most cases and produce `NaN` for anything malformed, which then
       * renders as `₹NaN` on the billing screen instead of failing here.
       *
       * Dividing at this boundary rather than in the UI keeps every consumer from
       * having to remember, and this is the only place the raw value is read.
       */
      amount: toMajorUnits(invoice.amount),
      currency: (invoice.currency ?? 'INR').toUpperCase(),
      issuedAt: invoice.issued_at ? new Date(invoice.issued_at * 1000).toISOString() : null,
      paidAt: invoice.paid_at ? new Date(invoice.paid_at * 1000).toISOString() : null,
      shortUrl: invoice.short_url ?? null,
    }));
  } catch (error) {
    throw new ExternalServiceError(
      'Razorpay',
      `Could not load invoices: ${error instanceof Error ? error.message : String(error)}`
    );
  }
};
