'use client';

import {
  Alert,
  Box,
  Button,
  Card,
  Grid,
  HStack,
  Label,
  Switch,
  Text,
  VStack,
  toast,
} from '@paalstack/react-ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { LoadingState, PageHeader } from '@/components/ui';
import { subscriptionQueryKeys, useSubscription } from '@/hooks/queries';
import { track } from '@/lib/analytics';
import { PLAN_DISPLAY } from '@/lib/billing/plan-display';

import { InvoiceList } from './invoice-list';
import { PlanCard } from './plan-card';
import { openRazorpayCheckout } from './razorpay-checkout';

import type { CheckoutHandoff } from '@/lib/billing/checkout';
import type { SubscriptionBillingCycle, SubscriptionPlan } from '@/lib/db/schema/subscriptions';
import type { ApiResponse } from '@/types';

const SELECTABLE_PLANS: SubscriptionPlan[] = ['free', 'pro', 'family', 'enterprise'];
const SALES_EMAIL = 'sales@paalstack.com';

const formatDate = (value: string | null): string =>
  value
    ? new Date(value).toLocaleDateString('en-IN', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      })
    : '—';

export const BillingView = () => {
  const { data: subscription, isLoading } = useSubscription();
  const queryClient = useQueryClient();
  const [billingCycle, setBillingCycle] = useState<SubscriptionBillingCycle>('monthly');
  const [isBusy, setIsBusy] = useState(false);

  const refetchSubscription = () =>
    queryClient.invalidateQueries({ queryKey: subscriptionQueryKeys.mine() });

  /**
   * The plan upgrade, start to finish.
   *
   * Three steps that used to be one redirect:
   *
   *   1. ask the server to create a Razorpay subscription and hand back its id,
   *   2. open the Checkout modal, where the customer authorises the mandate,
   *   3. post the signed triple back so the server can verify it and upgrade.
   *
   * Step 3 is not what grants access — the webhook is — but it is what lets this
   * screen show the new plan without waiting for webhook delivery. Both paths write
   * the same resolved state, so whichever lands first wins.
   *
   * A dismissed modal returns `null` and is treated as a no-op, not an error: the
   * customer changed their mind, and nothing was charged.
   */
  const handleSelectPlan = async (plan: SubscriptionPlan) => {
    if (plan === 'enterprise') {
      window.location.href = `mailto:${SALES_EMAIL}?subject=Enterprise plan enquiry`;
      return;
    }

    /**
     * `free` is not purchasable — there is nothing to check out. Downgrading is
     * done by cancelling the paid subscription, which lets it lapse to free at
     * period end, so this is a no-op rather than an error the customer can act on.
     */
    if (plan === 'free') return;

    setIsBusy(true);
    try {
      const startResponse = await fetch('/api/subscriptions/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan, billingCycle }),
      });
      const started = (await startResponse.json()) as ApiResponse<CheckoutHandoff>;

      if (!started.success) {
        toast.error(started.error.message);
        return;
      }

      track('checkout_started', { plan, billingCycle });

      const result = await openRazorpayCheckout(started.data, PLAN_DISPLAY[plan].name);
      if (!result) return;

      const verifyResponse = await fetch('/api/subscriptions/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          razorpayPaymentId: result.razorpay_payment_id,
          razorpaySubscriptionId: result.razorpay_subscription_id,
          razorpaySignature: result.razorpay_signature,
        }),
      });
      const verified = (await verifyResponse.json()) as ApiResponse<{
        applied: boolean;
        status?: string;
      }>;

      if (!verified.success) {
        toast.error(verified.error.message);
        return;
      }

      /**
       * `applied: false` means the mandate is authorised but not yet active. The
       * webhook will settle it, so the message says what is happening rather than
       * claiming a failure or a success.
       */
      if (!verified.data.applied) {
        toast.info('Payment received. Your plan will activate in a moment.');
      } else {
        toast.success(`You are on the ${PLAN_DISPLAY[plan].name} plan.`);
      }

      await refetchSubscription();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : 'Something went wrong. Please try again.'
      );
    } finally {
      setIsBusy(false);
    }
  };

  const handleCancel = async () => {
    setIsBusy(true);
    try {
      const response = await fetch('/api/subscriptions/cancel', { method: 'POST' });
      const body = (await response.json()) as ApiResponse<{ cancelAtPeriodEnd: boolean }>;
      if (!body.success) {
        toast.error(body.error.message);
        return;
      }
      toast.success('Your plan will not renew after the current period.');
      await refetchSubscription();
    } catch {
      toast.error('Failed to cancel. Please try again.');
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <Box className="flex flex-1 flex-col overflow-y-auto">
      <PageHeader title="Billing" description="Manage your plan and see your invoices" />

      <Box className="space-y-6 p-6">
        {/*
          Said once, above the cards, rather than as a toast per click. A toast
          disappears; this stays until the deployment is configured, which is the
          only thing that resolves it. The customer cannot fix it and is not asked
          to - the wording says the feature is not available yet, not that their
          payment failed.
        */}
        {subscription && !subscription.billingEnabled && (
          <Alert
            colorVariant="warning"
            title="Plans are not on sale yet"
            description="Card payments are still being set up. You are on the free plan and nothing has been charged. This page will show prices and let you upgrade once billing is live."
          />
        )}

        {isLoading || !subscription ? (
          <LoadingState label="Loading subscription…" />
        ) : (
          <Card header={{ title: 'Current subscription' }}>
            <VStack className="gap-1.5">
              <Text className="text-sm">
                Plan: <span className="font-semibold">{subscription.plan}</span> (
                {subscription.status})
              </Text>
              {subscription.currentPeriodEnd && (
                <Text className="text-muted-foreground text-sm">
                  {subscription.cancelAtPeriodEnd ? 'Cancels on' : 'Renews on'}{' '}
                  {formatDate(subscription.currentPeriodEnd)}
                </Text>
              )}
              {subscription.plan !== 'free' && !subscription.cancelAtPeriodEnd && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-destructive w-fit px-0"
                  disabled={isBusy}
                  onClick={() => void handleCancel()}
                >
                  Cancel subscription
                </Button>
              )}
            </VStack>
          </Card>
        )}

        <HStack className="items-center gap-2.5">
          <Label htmlFor="billing-cycle" className="text-sm">
            Monthly
          </Label>
          <Switch
            id="billing-cycle"
            checked={billingCycle === 'yearly'}
            onCheckedChange={(checked) => setBillingCycle(checked ? 'yearly' : 'monthly')}
          />
          <Label htmlFor="billing-cycle" className="text-sm">
            Yearly <span className="text-muted-foreground">(2 months free)</span>
          </Label>
        </HStack>

        <Grid className="grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-4">
          {SELECTABLE_PLANS.map((plan) => (
            <PlanCard
              key={plan}
              plan={plan}
              currentPlan={subscription?.plan ?? 'free'}
              isCurrentPeriodCancelling={Boolean(subscription?.cancelAtPeriodEnd)}
              isBusy={isBusy}
              billingEnabled={subscription?.billingEnabled ?? false}
              onSelect={(selected) => void handleSelectPlan(selected)}
            />
          ))}
        </Grid>

        {/*
          Invoices replace the Stripe Customer Portal. Razorpay has no
          customer-facing portal, so the history is rendered here and each row links
          to Razorpay's hosted invoice page for the PDF. Card updates are not offered
          because there is no API for them on a live mandate - see PRD 3.14.
        */}
        {subscription && subscription.plan !== 'free' && (
          <Card header={{ title: 'Invoices' }}>
            <InvoiceList />
          </Card>
        )}
      </Box>
    </Box>
  );
};
