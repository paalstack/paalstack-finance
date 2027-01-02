'use client';

import { Badge, Box, Button, Card, Text, VStack } from '@paalstack/react-ui';

import { PLAN_DISPLAY } from '@/lib/billing/plan-display';

import type { SubscriptionPlan } from '@/lib/db/schema/subscriptions';

type PlanCardProps = {
  plan: SubscriptionPlan;
  currentPlan: SubscriptionPlan;
  isCurrentPeriodCancelling: boolean;
  isBusy: boolean;
  /**
   * False when this deployment has no payment credentials.
   *
   * The button is then disabled with an honest label rather than firing a request
   * that can only fail. `enterprise` is exempt: it is a mailto, not a purchase.
   */
  billingEnabled: boolean;
  onSelect: (plan: SubscriptionPlan) => void;
};

/**
 * What the plan card's button says.
 *
 * Pulled out of the component so the rules can be tested without a DOM - the
 * project has no component-test harness, and adding one to check four strings
 * would be more machinery than the thing it measures.
 *
 * Order matters. `isCurrent` outranks everything: the current plan must not read
 * "Unavailable" just because billing is off, because nothing is wrong with it.
 * `enterprise` outranks billing too: it is a mailto, not a purchase, so it stays
 * actionable on a deployment with no payment credentials.
 */
export const planActionLabel = ({
  plan,
  currentPlan,
  isCurrentPeriodCancelling,
  billingEnabled,
}: {
  plan: SubscriptionPlan;
  currentPlan: SubscriptionPlan;
  isCurrentPeriodCancelling: boolean;
  billingEnabled: boolean;
}): string => {
  if (plan === currentPlan)
    return isCurrentPeriodCancelling ? 'Cancels at period end' : 'Current plan';
  if (plan === 'enterprise') return 'Contact sales';
  if (!billingEnabled) return 'Unavailable';
  if (plan === 'free') return 'Downgrade';
  return 'Upgrade';
};

/**
 * Whether the button is dead.
 *
 * `free` is always disabled: there is nothing to check out, and downgrading is
 * done by cancelling, which the subscription card owns.
 *
 * A purchasable plan on a deployment with no credentials is disabled rather than
 * left clickable, because the only thing a click can produce is a toast reading
 * "Razorpay: Billing is not configured" - an internal string the customer cannot
 * act on, on a button that should not have been offered.
 */
export const isPlanActionDisabled = ({
  plan,
  currentPlan,
  isBusy,
  billingEnabled,
}: {
  plan: SubscriptionPlan;
  currentPlan: SubscriptionPlan;
  isBusy: boolean;
  billingEnabled: boolean;
}): boolean => {
  if (plan === currentPlan) return true;
  if (isBusy) return true;
  if (plan === 'free') return true;
  const isPurchasable = plan !== 'enterprise';
  return isPurchasable && !billingEnabled;
};

export const PlanCard = ({
  plan,
  currentPlan,
  isCurrentPeriodCancelling,
  isBusy,
  billingEnabled,
  onSelect,
}: PlanCardProps) => {
  const display = PLAN_DISPLAY[plan];
  const isCurrent = plan === currentPlan;

  const actionLabel = planActionLabel({
    plan,
    currentPlan,
    isCurrentPeriodCancelling,
    billingEnabled,
  });
  const isDisabled = isPlanActionDisabled({ plan, currentPlan, isBusy, billingEnabled });

  return (
    <Card
      header={{ title: display.name, description: display.description }}
      action={isCurrent ? <Badge label="Current" variant="default" /> : undefined}
    >
      <VStack className="gap-4">
        <Box>
          {display.priceMonthly === null ? (
            <Text className="text-2xl font-bold">Custom</Text>
          ) : (
            <Text className="text-2xl font-bold">
              ₹{display.priceMonthly}
              <span className="text-muted-foreground text-sm font-normal">/month</span>
            </Text>
          )}
        </Box>

        <VStack className="gap-1.5">
          {display.features.map((feature) => (
            <Text key={feature} className="text-muted-foreground text-sm">
              ✓ {feature}
            </Text>
          ))}
        </VStack>

        <Button
          variant={isCurrent ? 'outline' : 'default'}
          disabled={isDisabled}
          onClick={() => onSelect(plan)}
          className="w-full"
        >
          {actionLabel}
        </Button>
      </VStack>
    </Card>
  );
};
