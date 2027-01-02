import { createHmac, randomUUID } from 'node:crypto';

import { expect, test } from '@playwright/test';
import postgres from 'postgres';

/**
 * Billing, end to end, through the real webhook route.
 *
 * What this covers that the unit tests cannot
 * -------------------------------------------
 * `webhook-handlers.test.ts` tests `classifyRazorpayEvent` and the status mapping
 * as pure functions, and `checkout-confirm.test.ts` tests the callback decision.
 * Neither touches the thing that actually goes wrong in production: the bytes.
 *
 * The route verifies an HMAC over `request.text()`. If anything parses the body
 * first, or re-serialises it, every genuine webhook is rejected with a 400 and the
 * only symptom is subscriptions that never activate. That failure is invisible to
 * a unit test and invisible to a type check, and it is the single most common way
 * a Razorpay integration breaks. So this spec posts a real signed payload at a
 * running server and then reads the row back.
 *
 * Why no session
 * --------------
 * The webhook is not user-authenticated; it is signature-authenticated. That makes
 * it the one billing path CI can exercise without a Supabase session, and it is
 * also the path that actually grants access. The browser callback is covered by
 * `checkout-confirm.test.ts` and by three hand-driven live payments.
 *
 * Why serial
 * ----------
 * Each case builds on the row the previous one wrote: `charged` asserts the amount
 * on the subscription `activated` created, and `halted` asserts that row came back
 * to free. Run in parallel they would race and the failures would look like flake.
 *
 * What this does NOT prove
 * ------------------------
 * That Razorpay accepts our request and sends us a real event. That needs live
 * credentials and a real mandate; this is our side of the contract only. The
 * price-fallback branch (plan lookup when an event carries no payment) is also not
 * asserted, because it makes a live Razorpay call - it is covered by the unit test
 * with the client mocked.
 *
 * Requires `TEST_DATABASE_URL`, `RAZORPAY_WEBHOOK_SECRET` and the `RAZORPAY_KEY_*`
 * pair (any value: the webhook path never calls Razorpay). Skips without them, so
 * a checkout with no database does not fail.
 */

test.describe.configure({ mode: 'serial' });

const databaseUrl = process.env.TEST_DATABASE_URL;
const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
const proMonthlyPlanId = process.env.RAZORPAY_PLAN_PRO_MONTHLY ?? 'plan_e2e_pro_monthly';

/**
 * Skipped locally, failed in CI.
 *
 * A skip is the failure mode this file exists to prevent. On a developer machine
 * with no scratch database, skipping is right - the spec cannot run and failing
 * would just teach people to ignore it. In CI the variables are set by the
 * workflow, so a missing one means the job is misconfigured, and a green run where
 * every billing case silently skipped reads as "billing is covered" when nothing
 * ran. Throwing at import time is the only version of this that cannot be missed.
 */
if (process.env.CI && !(databaseUrl && webhookSecret)) {
  throw new Error(
    'billing e2e needs TEST_DATABASE_URL and RAZORPAY_WEBHOOK_SECRET. In CI these come from the e2e job env; a missing one means the workflow is wrong, not that this suite should skip.'
  );
}

const suite = databaseUrl && webhookSecret ? test.describe : test.describe.skip;

/** Signs exactly as Razorpay does: HMAC-SHA256 of the raw body, hex. */
const sign = (rawBody: string, secret: string): string =>
  createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');

suite('billing webhook', () => {
  let sql: ReturnType<typeof postgres>;
  let userId = '';
  const subscriptionId = `sub_E2E${randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;

  test.beforeAll(async () => {
    sql = postgres(databaseUrl as string, { prepare: false, max: 1 });

    userId = randomUUID();

    /**
     * A profile is required: `subscriptions.user_id` is a foreign key onto it, so
     * without this the upsert fails with 23503 and the test would be measuring the
     * wrong thing. Created here rather than assumed to exist, because a test that
     * needs a seed to have run passes on the developer's machine and fails on a
     * fresh database.
     */
    await sql`
      insert into profiles (id, email, full_name, currency, timezone)
      values (${userId}, ${`e2e-webhook-${userId.slice(0, 8)}@example.test`}, 'E2E Webhook', 'INR', 'Asia/Kolkata')
    `;
  });

  test.afterAll(async () => {
    if (!sql) return;
    // Cascade would handle this, but being explicit means a failed run does not
    // leave rows that confuse the next one.
    await sql`delete from subscriptions where user_id = ${userId}`;
    await sql`delete from profiles where id = ${userId}`;
    await sql.end();
  });

  /** The row as the app wrote it, or null when it wrote nothing. */
  const readSubscription = async () => {
    const rows = await sql`
      select plan, status, billing_cycle, price_amount, currency,
             provider, provider_subscription_id, current_period_end
      from subscriptions where user_id = ${userId}
    `;
    return rows[0] ?? null;
  };

  /**
   * The row, failing the test when there is none.
   *
   * `expect(row).not.toBeNull()` reads fine but narrows nothing for TypeScript, so
   * every field access after it needs a `!`. Throwing here means the assertion
   * message names the actual problem - the app wrote no row - instead of a
   * property access on null somewhere below.
   */
  const requireSubscription = async () => {
    const row = await readSubscription();
    if (!row) throw new Error('Expected a subscriptions row for the e2e user, found none');
    return row;
  };

  const payload = (event: string, overrides: Record<string, unknown> = {}) => ({
    event,
    payload: {
      subscription: {
        entity: {
          id: subscriptionId,
          plan_id: proMonthlyPlanId,
          status: 'active',
          current_start: 1_790_000_000,
          current_end: 1_792_000_000,
          ended_at: null,
          start_at: 1_790_000_000,
          quantity: 1,
          notes: { userId, plan: 'pro', billingCycle: 'monthly' },
          customer_id: 'cust_E2E0000000001',
          ...overrides,
        },
      },
    },
  });

  const post = async (
    request: import('@playwright/test').APIRequestContext,
    body: unknown,
    options: { signature?: string | null } = {}
  ) => {
    /**
     * The body is serialised once, here, and those exact bytes are both signed and
     * sent. Serialising twice is how this test would become a lie: the route would
     * compute an HMAC over different bytes than the ones signed here and reject a
     * perfectly good event, or worse, accept one whose signature never covered
     * what was parsed.
     */
    const raw = JSON.stringify(body);
    const signature =
      options.signature === null ? null : (options.signature ?? sign(raw, webhookSecret as string));

    const response = await request.post('/api/webhooks/billing', {
      headers: {
        'content-type': 'application/json',
        ...(signature ? { 'x-razorpay-signature': signature } : {}),
      },
      data: raw,
      failOnStatusCode: false,
    });

    return { status: response.status(), text: await response.text() };
  };

  test('rejects a forged signature and writes nothing', async ({ request }) => {
    const result = await post(request, payload('subscription.activated'), {
      signature: 'deadbeef',
    });

    expect(result.status).toBe(400);
    // The point of the test: a rejected event must not reach the handler. If this
    // were 400 *after* an upsert, the signature would be decorative.
    expect(await readSubscription()).toBeNull();
  });

  test('rejects a body signed with the wrong secret', async ({ request }) => {
    /**
     * A signature of the right shape and length but keyed with a different secret.
     * This is the case a naive "does the header exist" check would pass, and it is
     * exactly what a rotated or misconfigured webhook secret produces.
     */
    const body = payload('subscription.activated');
    const wrong = sign(JSON.stringify(body), 'whsec_not_the_configured_secret');

    const result = await post(request, body, { signature: wrong });

    expect(result.status).toBe(400);
    expect(await readSubscription()).toBeNull();
  });

  test('rejects a missing signature header', async ({ request }) => {
    const result = await post(request, payload('subscription.activated'), { signature: null });

    expect(result.status).toBe(400);
    expect(await readSubscription()).toBeNull();
  });

  test('accepts a genuine event and grants the plan', async ({ request }) => {
    /**
     * The whole chain in one assertion: signature over the raw bytes, event
     * classification, `notes.userId` resolution, plan resolution, the upsert, and
     * the column values. `activated` carries no payment object, which is the shape
     * that used to write `priceAmount = 0`.
     */
    const result = await post(request, payload('subscription.activated'));

    expect(result.status).toBe(200);
    expect(JSON.parse(result.text)).toEqual({ received: true });

    const row = await requireSubscription();
    expect(row.plan).toBe('pro');
    expect(row.status).toBe('active');
    expect(row.billing_cycle).toBe('monthly');
    expect(row.provider).toBe('razorpay');
    expect(row.provider_subscription_id).toBe(subscriptionId);
    expect(new Date(row.current_period_end).getTime()).toBe(1_792_000_000 * 1000);
  });

  test('takes the amount from the payment when the event carries one', async ({ request }) => {
    /**
     * `charged` includes the payment, and the payment is the amount actually taken
     * - it outranks the plan price. 29900 paise is 299.00, so the assertion is on
     * the paise-to-rupees conversion as much as on precedence: getting that wrong
     * by 100x is the classic Razorpay bug, and it would show the customer a
     * 29,900 rupee subscription.
     */
    const body = payload('subscription.charged');

    const result = await post(request, {
      ...body,
      payload: {
        ...body.payload,
        payment: { entity: { id: 'pay_E2E0000000001', amount: 29_900, currency: 'INR' } },
      },
    });

    expect(result.status).toBe(200);

    const row = await requireSubscription();
    expect(Number(row.price_amount)).toBe(299);
    expect(row.currency).toBe('INR');
  });

  test('answers 200 for an event it deliberately ignores', async ({ request }) => {
    /**
     * Razorpay retries anything non-2xx. Answering 404 or 400 for an event we chose
     * not to act on turns into a retry loop for an event that will never be
     * processable, so `ignore` must still be a 200. Asserted because "return 200
     * and do nothing" is exactly the branch someone later tidies into a 400.
     */
    const before = await readSubscription();
    const result = await post(request, { event: 'payment.failed', payload: {} });

    expect(result.status).toBe(200);
    expect(await readSubscription()).toEqual(before);
  });

  test('writes nothing when the event carries no user id', async ({ request }) => {
    /**
     * Razorpay sends `notes: []` rather than `{}` when nothing was set, and a
     * subscription we cannot attribute to a user must not be attributed to
     * anyone. The route answers 200 because the event is genuinely ours and
     * genuinely verified; there is simply nobody to grant it to.
     */
    const freshId = `sub_E2E${randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
    const result = await post(
      request,
      payload('subscription.activated', { id: freshId, notes: [] })
    );

    expect(result.status).toBe(200);

    const rows = await sql`
      select id from subscriptions where provider_subscription_id = ${freshId}
    `;
    expect(rows).toHaveLength(0);
  });

  test('a halted subscription loses the plan', async ({ request }) => {
    /**
     * `halted` means every retry was exhausted: the card is dead. Leaving the
     * customer on a paid plan because nobody formally cancelled would be granting
     * access for money that was never collected. The row must come back to free.
     */
    const result = await post(request, payload('subscription.halted', { status: 'halted' }));

    expect(result.status).toBe(200);

    const row = await requireSubscription();
    expect(row.plan).toBe('free');
  });
});
