import { describe, expect, it } from 'vitest';

import { isPlanActionDisabled, planActionLabel } from './plan-card';

import type { SubscriptionPlan } from '@/lib/db/schema/subscriptions';

/**
 * The plan card's button, as rules rather than pixels.
 *
 * The case that matters is the last group: a deployment with no Razorpay
 * credentials. Production ran in that state on 2027-01-02 and the screen offered
 * four Upgrade buttons that could only fail, each with a toast reading
 * "Razorpay: Billing is not configured". Nothing here is about styling; it is
 * about not offering an action that cannot complete.
 */

const label = (
  plan: SubscriptionPlan,
  currentPlan: SubscriptionPlan,
  billingEnabled: boolean,
  cancelling = false
) => planActionLabel({ plan, currentPlan, isCurrentPeriodCancelling: cancelling, billingEnabled });

const disabled = (
  plan: SubscriptionPlan,
  currentPlan: SubscriptionPlan,
  billingEnabled: boolean,
  isBusy = false
) => isPlanActionDisabled({ plan, currentPlan, isBusy, billingEnabled });

describe('planActionLabel', () => {
  it('names the current plan, and says when it is winding down', () => {
    expect(label('pro', 'pro', true)).toBe('Current plan');
    expect(label('pro', 'pro', true, true)).toBe('Cancels at period end');
  });

  it('calls an upward move an upgrade and free a downgrade', () => {
    expect(label('pro', 'free', true)).toBe('Upgrade');
    expect(label('family', 'pro', true)).toBe('Upgrade');
    expect(label('free', 'pro', true)).toBe('Downgrade');
  });

  it('keeps enterprise as a sales contact on a deployment with no billing', () => {
    /**
     * Enterprise is a mailto, so it is not gated on payment credentials. Marking
     * it "Unavailable" would hide the one route that still works.
     */
    expect(label('enterprise', 'free', false)).toBe('Contact sales');
  });

  it('says unavailable rather than upgrade when billing is off', () => {
    expect(label('pro', 'free', false)).toBe('Unavailable');
    expect(label('family', 'pro', false)).toBe('Unavailable');
  });

  it('does not mark the current plan unavailable', () => {
    /**
     * Ordering regression. If the billing check ran first, a customer on Pro would
     * see their own plan labelled "Unavailable", which reads as if it had been
     * revoked.
     */
    expect(label('pro', 'pro', false)).toBe('Current plan');
  });
});

describe('isPlanActionDisabled', () => {
  it('disables the current plan and free', () => {
    expect(disabled('pro', 'pro', true)).toBe(true);
    expect(disabled('free', 'free', true)).toBe(true);
    expect(disabled('free', 'pro', true)).toBe(true);
  });

  it('allows a purchasable upgrade when billing is configured', () => {
    expect(disabled('pro', 'free', true)).toBe(false);
    expect(disabled('family', 'pro', true)).toBe(false);
  });

  it('disables a purchasable plan when billing is not configured', () => {
    /**
     * The whole point. A click here can only produce an error toast, so the button
     * does not offer the click.
     */
    expect(disabled('pro', 'free', false)).toBe(true);
    expect(disabled('family', 'pro', false)).toBe(true);
  });

  it('leaves enterprise clickable with no billing configured', () => {
    expect(disabled('enterprise', 'free', false)).toBe(false);
  });

  it('disables everything while a request is in flight', () => {
    expect(disabled('pro', 'free', true, true)).toBe(true);
    expect(disabled('enterprise', 'free', true, true)).toBe(true);
  });
});
