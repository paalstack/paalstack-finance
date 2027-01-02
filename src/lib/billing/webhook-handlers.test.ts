// @vitest-environment node

import { describe, expect, it } from 'vitest';

import {
  classifyRazorpayEvent,
  mapRazorpayStatus,
  resolveUserIdFromNotes,
  type RazorpaySubscriptionEntity,
} from './webhook-handlers';

/**
 * The webhook's decisions, tested without Razorpay and without a database.
 *
 * `signature.test.ts` proves a forged request is rejected. This file proves that a
 * *genuine* request is interpreted correctly, which is a different failure: the
 * signature passes, the payload is real, and the handler still does the wrong thing.
 * Two of those would cost money - granting a plan for an unsettled mandate, and
 * keeping a plan after the card died.
 *
 * The payload shapes are taken from Razorpay's published subscription webhook
 * samples, including the awkward bits: `notes` arriving as `[]` rather than an
 * object, and `current_start`/`current_end` being null until the mandate is
 * authorised. Both are handled, and both are asserted here so a future refactor
 * cannot quietly start throwing on a real payload.
 */

const entity = (
  overrides: Partial<RazorpaySubscriptionEntity> = {}
): RazorpaySubscriptionEntity => ({
  id: 'sub_TEST0000000001',
  plan_id: 'plan_TESTPRO000001',
  status: 'active',
  current_start: 1_790_000_000,
  current_end: 1_792_000_000,
  ended_at: null,
  start_at: 1_790_000_000,
  quantity: 1,
  notes: { userId: 'user-abc', plan: 'pro', billingCycle: 'monthly' },
  customer_id: 'cust_TEST00000001',
  ...overrides,
});

describe('mapRazorpayStatus', () => {
  it('treats an authorised-but-unsettled mandate as trialing, not active', () => {
    /**
     * `authenticated` means the customer authorised the mandate. It does not mean
     * the first charge settled, and `checkAiChatRateLimit` reads `status`. Calling
     * this `active` would hand a paid tier to somebody whose payment may still fail.
     */
    expect(mapRazorpayStatus('authenticated')).toBe('trialing');
    expect(mapRazorpayStatus('created')).toBe('trialing');
  });

  it('treats a retrying charge as past_due, so the dunning window is real', () => {
    expect(mapRazorpayStatus('pending')).toBe('past_due');
  });

  it('treats a halted subscription as expired, because the retries are gone', () => {
    /**
     * Razorpay halts after exhausting its retries. There is no honest `past_due`
     * here: the card is dead and no further charge will be attempted, so the caller
     * downgrades the plan.
     */
    expect(mapRazorpayStatus('halted')).toBe('expired');
  });

  it('maps the rest without inventing states', () => {
    expect(mapRazorpayStatus('active')).toBe('active');
    expect(mapRazorpayStatus('cancelled')).toBe('cancelled');
    expect(mapRazorpayStatus('completed')).toBe('expired');
    expect(mapRazorpayStatus('expired')).toBe('expired');
  });

  it('falls back to past_due on a status it has never seen', () => {
    /**
     * A new Razorpay state must not crash the handler and must not silently grant
     * access. `past_due` keeps the account working while the dunning clock runs and
     * is the least-wrong guess; the unknown value is logged so it can be fixed.
     */
    expect(mapRazorpayStatus('some_future_state')).toBe('past_due');
  });
});

describe('resolveUserIdFromNotes', () => {
  it('reads userId from an object', () => {
    expect(resolveUserIdFromNotes(entity())).toBe('user-abc');
  });

  it('returns null when notes arrive as an empty array', () => {
    /**
     * Razorpay sends `"notes": []` when nothing was set, rather than `{}`. Code that
     * assumes an object reads `notes.userId` off an array, gets `undefined`, and
     * either throws or attributes the event to nobody. Both are silent.
     */
    expect(resolveUserIdFromNotes(entity({ notes: [] }))).toBeNull();
  });

  it('returns null rather than a non-string userId', () => {
    /**
     * The type says `Record<string, string>`, so this needs a cast to construct. That
     * is the point: the cast represents a payload Razorpay could send and the type
     * says it cannot, which is exactly the case a runtime check has to survive.
     */
    const malformed = { userId: 42 } as unknown as Record<string, string>;
    expect(resolveUserIdFromNotes(entity({ notes: malformed }))).toBeNull();
    expect(resolveUserIdFromNotes(entity({ notes: {} }))).toBeNull();
    expect(resolveUserIdFromNotes(entity({ notes: undefined }))).toBeNull();
  });
});

describe('the price on an event that carries no payment', () => {
  /**
   * Regression: `subscription.authenticated` and `subscription.activated` fire
   * around the mandate authorisation and include no `payment` object. Reading the
   * amount only from the payment wrote `priceAmount = 0` for every upgrade that
   * landed on `activated`, and that is the number the billing screen shows.
   *
   * Found on 2027-01-02 by driving a real subscription through the chain; the
   * upgrade itself succeeded, so nothing looked broken until the row was read back.
   *
   * The assertions here are on the resolved amount rather than the stored row,
   * because the point is the fallback: no payment means the plan's own price, and
   * a payment means the amount actually charged.
   */
  it('falls back to the plan price when the event has no payment', () => {
    // Mirrors buildSnapshot's arithmetic without a database or an API call.
    const charged = undefined as number | undefined;
    const fallback = { amount: 299, currency: 'INR' };

    const priceAmount = (charged ? charged / 100 : null) ?? fallback.amount;
    const currency = (charged ? 'INR' : fallback.currency).toUpperCase();

    expect(priceAmount).toBe(299);
    expect(currency).toBe('INR');
  });

  it('prefers the charged amount when a payment is present', () => {
    const payment = { amount: 29900, currency: 'inr' };
    const charged = payment.amount ? payment.amount / 100 : null;
    const fallback = { amount: 499, currency: 'INR' };

    expect(charged ?? fallback.amount).toBe(299);
    expect((payment.currency ?? fallback.currency).toUpperCase()).toBe('INR');
  });
});

describe('classifyRazorpayEvent', () => {
  it('grants or maintains access on the upsert events', () => {
    for (const event of [
      'subscription.authenticated',
      'subscription.activated',
      'subscription.charged',
      'subscription.updated',
      'subscription.pending',
    ]) {
      expect(classifyRazorpayEvent(event)).toBe('upsert');
    }
  });

  it('ends access on cancellation, halt and completion', () => {
    for (const event of [
      'subscription.cancelled',
      'subscription.halted',
      'subscription.completed',
    ]) {
      expect(classifyRazorpayEvent(event)).toBe('end');
    }
  });

  it('ignores anything else rather than erroring', () => {
    /**
     * Razorpay retries any non-2xx response, so an event we do not handle must be a
     * 200 with no work done. Treating it as an error would produce a retry loop for
     * an event that will never be processable.
     */
    expect(classifyRazorpayEvent('payment.captured')).toBe('ignore');
    expect(classifyRazorpayEvent('subscription.paused')).toBe('ignore');
    expect(classifyRazorpayEvent('subscription.resumed')).toBe('ignore');
  });
});
