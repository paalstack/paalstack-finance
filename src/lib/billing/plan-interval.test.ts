import { describe, expect, it } from 'vitest';

import { planIntervalMismatch, REQUIRED_PLAN_INTERVAL } from './plans';

/**
 * The interval rule, without a live account.
 *
 * This exists because of a real afternoon: two live plans were created as
 * `yearly x 12`, which Razorpay reads as once every twelve years. The dashboard
 * shows it as "Once in 12 Years", and nothing in the code would ever have
 * questioned it - the id resolves, checkout succeeds, the row looks right. Plans
 * are immutable, so the mistake is permanent.
 */

describe('planIntervalMismatch', () => {
  it('accepts the shape a correct yearly plan has', () => {
    expect(planIntervalMismatch({ id: 'plan_x', period: 'yearly', interval: 1 }, 'yearly')).toBe(
      null
    );
  });

  it('accepts the shape a correct monthly plan has', () => {
    expect(planIntervalMismatch({ id: 'plan_x', period: 'monthly', interval: 1 }, 'monthly')).toBe(
      null
    );
  });

  it('rejects yearly x 12, the mistake that actually happened', () => {
    /**
     * The exact shape of the two stale plans. Twelve years is not a typo that
     * shows up anywhere: the amount is right, the id resolves, and the only
     * visible symptom is one charge followed by a decade of silence.
     */
    const result = planIntervalMismatch(
      { id: 'plan_bad', period: 'yearly', interval: 12 },
      'yearly'
    );

    expect(result).toEqual({
      planId: 'plan_bad',
      configuredAs: 'yearly',
      actual: 'yearly x 12',
      expected: 'yearly x 1',
    });
  });

  it('rejects monthly x 12 as a yearly plan', () => {
    /**
     * The other way to express twelve months. Razorpay accepts it, and it is a
     * year, but the shape does not match what `REQUIRED_PLAN_INTERVAL` says, so
     * it fails loudly rather than passing on a technicality. Being strict here
     * costs one dashboard edit; being lenient means two valid shapes to reason
     * about forever.
     */
    expect(
      planIntervalMismatch({ id: 'plan_x', period: 'monthly', interval: 12 }, 'yearly')
    ).not.toBeNull();
  });

  it('rejects a yearly plan configured as monthly and vice versa', () => {
    expect(
      planIntervalMismatch({ id: 'plan_x', period: 'yearly', interval: 1 }, 'monthly')
    ).not.toBeNull();
    expect(
      planIntervalMismatch({ id: 'plan_x', period: 'monthly', interval: 1 }, 'yearly')
    ).not.toBeNull();
  });

  it('treats a plan with no period as a mismatch, not as fine', () => {
    /**
     * Silence is not evidence of correctness. If Razorpay's payload changes shape
     * or a field goes missing, the check must fail rather than pass by default.
     */
    expect(
      planIntervalMismatch({ id: 'plan_x', period: null, interval: null }, 'yearly')
    ).not.toBeNull();
    expect(planIntervalMismatch({ id: 'plan_x' }, 'monthly')).not.toBeNull();
  });

  it('compares the period case-insensitively', () => {
    // The dashboard and the API disagree on capitalisation; that is not a defect.
    expect(planIntervalMismatch({ id: 'plan_x', period: 'Yearly', interval: 1 }, 'yearly')).toBe(
      null
    );
  });

  it('requires interval 1 for both cycles', () => {
    expect(REQUIRED_PLAN_INTERVAL.monthly).toEqual({ period: 'monthly', interval: 1 });
    expect(REQUIRED_PLAN_INTERVAL.yearly).toEqual({ period: 'yearly', interval: 1 });
  });
});
