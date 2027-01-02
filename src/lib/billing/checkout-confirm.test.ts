// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchPlanAmount = vi.fn();

vi.mock('./plans', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('./plans');
  return { ...actual, fetchPlanAmount };
});

const { confirmCheckout } = await import('./checkout-confirm');
const { getRazorpayPlanId } = await import('./plans');

import type { RazorpaySubscriptionEntity } from './webhook-handlers';

/**
 * The decisions behind `POST /api/subscriptions/verify`.
 *
 * This endpoint used to verify the Checkout signature and returned 422 to genuine
 * callbacks on this account. The tests here are the reason that was safe to
 * remove: they pin the fact that ownership, not a signature, is what decides.
 *
 * `fetchPlanAmount` is mocked because it makes a live Razorpay call. Everything
 * else runs for real, including `resolvePlanFromRazorpayPlanId`.
 */

const USER = 'user-abc';

/**
 * Resolved through the app's own lookup rather than read from the environment.
 *
 * The first version read `process.env.RAZORPAY_PLAN_PRO_MONTHLY` directly. That
 * was a real id on the developer's machine and `undefined` on CI, so seven tests
 * passed locally and failed on the runner with "Unknown plan on that
 * subscription" - a green local suite proving nothing about CI. Asking
 * `getRazorpayPlanId` means the fixture follows whatever the configuration
 * actually is, and a plan-id change cannot silently break this file.
 */
const PRO_MONTHLY = getRazorpayPlanId('pro', 'monthly');

const entity = (
  overrides: Partial<RazorpaySubscriptionEntity> = {}
): RazorpaySubscriptionEntity => ({
  id: 'sub_TEST0000000001',
  plan_id: PRO_MONTHLY,
  status: 'active',
  current_start: 1_790_000_000,
  current_end: 1_792_000_000,
  ended_at: null,
  start_at: 1_790_000_000,
  quantity: 1,
  notes: { userId: USER, plan: 'pro', billingCycle: 'monthly' },
  customer_id: 'cust_TEST00000001',
  ...overrides,
});

beforeEach(() => {
  fetchPlanAmount.mockReset();
  fetchPlanAmount.mockResolvedValue({ amount: 299, currency: 'INR' });
});

describe('ownership is the check that decides', () => {
  it('applies when notes.userId is the caller', async () => {
    const result = await confirmCheckout(entity(), USER);
    expect(result).toMatchObject({
      outcome: 'applied',
      plan: 'pro',
      billingCycle: 'monthly',
      status: 'active',
    });
  });

  it('rejects a subscription belonging to another account', async () => {
    /**
     * The attack the signature was supposed to stop, and does not need to: a
     * caller posting somebody else's genuine subscription id. Razorpay returns
     * the real object, `notes.userId` is the other person, and the upgrade is
     * refused. No signature is involved and none is needed.
     */
    const result = await confirmCheckout(entity({ notes: { userId: 'someone-else' } }), USER);
    expect(result).toEqual({
      outcome: 'rejected',
      reason: 'That subscription does not belong to this account',
    });
  });

  it('rejects when notes arrive as an empty array', async () => {
    /**
     * Razorpay sends `"notes": []` rather than `{}` when nothing was set. Reading
     * `.userId` off an array yields undefined, which happens to reject here, but
     * only because undefined !== the caller id. Asserting the shape means a later
     * refactor cannot make an array compare equal by accident.
     */
    const result = await confirmCheckout(entity({ notes: [] }), USER);
    expect(result.outcome).toBe('rejected');
  });

  it('rejects a subscription whose plan id we do not sell', async () => {
    const result = await confirmCheckout(entity({ plan_id: 'plan_NOT_OURS_01' }), USER);
    expect(result).toEqual({ outcome: 'rejected', reason: 'Unknown plan on that subscription' });
  });
});

describe('status decides applied versus pending', () => {
  it('treats authenticated as trialing, not active', async () => {
    /**
     * An authorised mandate is not a settled payment, and the AI caps read
     * `status`. Same mapping as the webhook, so the two paths cannot disagree
     * about the same subscription.
     */
    const result = await confirmCheckout(entity({ status: 'authenticated' }), USER);
    expect(result).toMatchObject({ outcome: 'applied', status: 'trialing' });
  });

  it('does not apply a subscription that is still created', async () => {
    /**
     * `created` is the window between us creating the subscription and the
     * customer touching Checkout. Granting on it would hand a paid plan to
     * somebody who never agreed to pay.
     */
    const result = await confirmCheckout(entity({ status: 'created' }), USER);
    expect(result).toEqual({ outcome: 'pending', status: 'created' });
  });

  it('does not apply a failed or halted subscription', async () => {
    expect(await confirmCheckout(entity({ status: 'pending' }), USER)).toEqual({
      outcome: 'pending',
      status: 'pending',
    });
    expect(await confirmCheckout(entity({ status: 'halted' }), USER)).toEqual({
      outcome: 'pending',
      status: 'halted',
    });
  });
});

describe('the price', () => {
  it('records the plan price rather than zero', async () => {
    /**
     * Regression, and the reason this module reads the plan at all: the same
     * defect the webhook had. Verify usually runs before the webhook, so writing
     * 0 here shows the customer a ₹0 subscription until the webhook overwrites
     * it - and permanently if the webhook never lands.
     */
    const result = await confirmCheckout(entity(), USER);
    expect(result).toMatchObject({ priceAmount: 299, currency: 'INR' });
  });

  it('writes zero when the plan lookup fails, rather than guessing', async () => {
    /**
     * A wrong number on a receipt is worse than a missing one, and nothing gates
     * on `priceAmount`. The webhook retries the same lookup.
     */
    fetchPlanAmount.mockResolvedValue(null);
    const result = await confirmCheckout(entity(), USER);
    expect(result).toMatchObject({ priceAmount: 0, currency: 'INR' });
  });
});
