import { useQuery } from '@tanstack/react-query';

import type { BillingInvoice } from '@/lib/billing/invoices';
import type {
  SubscriptionBillingCycle,
  SubscriptionPlan,
  SubscriptionStatus,
} from '@/lib/db/schema/subscriptions';
import type { ApiResponse } from '@/types';

export type SubscriptionSummary = {
  id: string;
  userId: string;
  familyId: string | null;
  plan: SubscriptionPlan;
  status: SubscriptionStatus;
  billingCycle: SubscriptionBillingCycle;
  priceAmount: number;
  currency: string;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  trialEndsAt: string | null;
  canceledAt: string | null;
  /**
   * False when the deployment has no Razorpay credentials. The screen uses this to
   * stop offering an upgrade it cannot complete.
   */
  billingEnabled: boolean;
};

export const subscriptionQueryKeys = {
  all: ['subscription'] as const,
  mine: () => [...subscriptionQueryKeys.all, 'mine'] as const,
  invoices: () => [...subscriptionQueryKeys.all, 'invoices'] as const,
};

const fetchMySubscription = async (): Promise<SubscriptionSummary> => {
  const response = await fetch('/api/subscriptions/me');
  const body = (await response.json()) as ApiResponse<SubscriptionSummary>;
  if (!body.success) throw new Error(body.error.message);
  return body.data;
};

export const useSubscription = () =>
  useQuery({
    queryKey: subscriptionQueryKeys.mine(),
    queryFn: fetchMySubscription,
  });

const fetchInvoices = async (): Promise<BillingInvoice[]> => {
  const response = await fetch('/api/subscriptions/invoices');
  const body = (await response.json()) as ApiResponse<{ invoices: BillingInvoice[] }>;
  if (!body.success) throw new Error(body.error.message);
  return body.data.invoices;
};

/**
 * The caller's past invoices.
 *
 * `retry: false` because the common failure is "no paid subscription yet", which
 * the endpoint reports as a validation error. Retrying that three times delays the
 * honest empty state by a second and a half for no benefit.
 */
export const useSubscriptionInvoices = () =>
  useQuery({
    queryKey: subscriptionQueryKeys.invoices(),
    queryFn: fetchInvoices,
    retry: false,
  });
