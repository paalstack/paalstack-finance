'use client';

import { Box, Text, VStack } from '@paalstack/react-ui';

import { LoadingState } from '@/components/ui';
import { useSubscriptionInvoices } from '@/hooks/queries';

import type { BillingInvoice } from '@/lib/billing/invoices';

/**
 * The invoice history, replacing what the Stripe Customer Portal used to show.
 *
 * Razorpay has no customer-facing portal, so the list is rendered here instead of
 * linking out. Each row's link goes to Razorpay's own hosted invoice page, which is
 * where the PDF lives — so the customer still gets the document, just one click
 * further than a portal would have put it.
 *
 * Deliberately read-only. Nothing here can change a card: updating the mandate on a
 * live subscription needs Razorpay's dashboard flows, and offering a button that
 * cannot work would be worse than not offering it. That gap is documented in
 * `docs/PRD.md` §3.14 rather than hidden.
 */
const formatDate = (value: string | null): string =>
  value
    ? new Date(value).toLocaleDateString('en-IN', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      })
    : '—';

const formatAmount = (invoice: BillingInvoice): string =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: invoice.currency,
    maximumFractionDigits: 2,
  }).format(invoice.amount);

export const InvoiceList = () => {
  const { data, isLoading, isError } = useSubscriptionInvoices();

  if (isLoading) return <LoadingState label="Loading invoices…" />;

  /**
   * An error here is usually "no paid subscription yet" rather than a real failure,
   * because the endpoint refuses with a validation error when there is no provider
   * subscription to list. Saying so is more useful than a red box.
   */
  if (isError) {
    return (
      <Text className="text-muted-foreground text-sm">
        No invoices yet. They appear here after your first payment.
      </Text>
    );
  }

  if (!data || data.length === 0) {
    return (
      <Text className="text-muted-foreground text-sm">
        No invoices yet. They appear here after your first payment.
      </Text>
    );
  }

  return (
    <VStack className="gap-2">
      {data.map((invoice) => (
        <Box
          key={invoice.id}
          className="border-border flex items-center justify-between gap-4 border-b py-2 last:border-b-0"
        >
          <VStack className="gap-0.5">
            <Text className="text-sm font-medium">{invoice.number ?? invoice.id}</Text>
            <Text className="text-muted-foreground text-xs">
              {formatDate(invoice.issuedAt)} · {invoice.status.replace(/_/g, ' ')}
            </Text>
          </VStack>

          <Box className="flex items-center gap-4">
            <Text className="text-sm tabular-nums">{formatAmount(invoice)}</Text>
            {invoice.shortUrl && (
              <a
                href={invoice.shortUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-primary text-xs underline-offset-4 hover:underline"
              >
                View
              </a>
            )}
          </Box>
        </Box>
      ))}
    </VStack>
  );
};
