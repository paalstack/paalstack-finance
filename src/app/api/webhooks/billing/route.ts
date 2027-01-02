import { type NextRequest, NextResponse } from 'next/server';

import { handleRazorpayWebhookEvent, isBillingEnabled, logSignatureRejection } from '@/lib/billing';
import { verifyWebhookSignature } from '@/lib/billing/signature';
import { env } from '@/lib/env';
import { logger } from '@/lib/utils/logger';

export const runtime = 'nodejs';

/**
 * `docs/API_CONTRACT.md` §13.6 — server-to-server Razorpay webhook.
 *
 * Not user-authenticated: Razorpay has no session to send. Authenticity comes from
 * the `X-Razorpay-Signature` header, an HMAC-SHA256 of the **raw** body keyed with
 * `RAZORPAY_WEBHOOK_SECRET`.
 *
 * The body is read with `request.text()` and passed to the verifier as a string.
 * This is the one detail that breaks most Razorpay integrations: `request.json()`
 * followed by `JSON.stringify` re-serialises the body (key order, whitespace,
 * unicode escaping) and the signature never matches. Nothing in this file may parse
 * the body before it is verified, which is why the parse happens after.
 *
 * `maxDuration` is raised because a burst of subscription events after a payment
 * failure is handled one request at a time, and the default is not enough to drain
 * a backlog of retries.
 */
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

export const POST = async (request: NextRequest) => {
  if (!isBillingEnabled() || !env.RAZORPAY_WEBHOOK_SECRET) {
    /**
     * 503, not 400. A missing secret is our misconfiguration; answering 400 would
     * tell Razorpay the payload was bad and it would stop retrying events that
     * become processable the moment the env is fixed.
     */
    return NextResponse.json({ error: 'Billing is not configured' }, { status: 503 });
  }

  const signature = request.headers.get('x-razorpay-signature');
  const rawBody = await request.text();

  if (!signature) {
    logSignatureRejection({
      hasSignature: false,
      bodyLength: rawBody.length,
      secretConfigured: true,
    });
    return NextResponse.json({ error: 'Missing x-razorpay-signature header' }, { status: 400 });
  }

  const valid = verifyWebhookSignature({
    rawBody,
    signature,
    secret: env.RAZORPAY_WEBHOOK_SECRET,
  });

  if (!valid) {
    logSignatureRejection({
      hasSignature: true,
      bodyLength: rawBody.length,
      secretConfigured: true,
    });
    return NextResponse.json({ error: 'Signature verification failed' }, { status: 400 });
  }

  try {
    const payload = JSON.parse(rawBody) as unknown;
    await handleRazorpayWebhookEvent(payload as never);

    /**
     * Always 200 once the signature verified, even for an event we ignored.
     * Razorpay retries any non-2xx, so returning 404 for an unhandled type would
     * produce a retry loop for events we have deliberately chosen not to act on.
     */
    return NextResponse.json({ received: true });
  } catch (err) {
    /**
     * A handler failure is a 500 on purpose: it means we could not apply a verified
     * event, which is exactly the case where a Razorpay retry is the right outcome.
     */
    /**
     * The cause, not only Drizzle's wrapper.
     *
     * Drizzle's message is `Failed query: insert into "subscriptions" ...` plus the
     * parameter list - which names the statement and says nothing about why it
     * failed. A foreign-key violation and a bad enum both read identically, and
     * the first attempt at debugging this e2e failure went to the wrong place
     * because of it. `cause.code` is the Postgres SQLSTATE (23503 is a foreign key,
     * 22P02 an invalid input value), which is the one field that identifies it.
     */
    const cause = (err as { cause?: { message?: string; code?: string } }).cause;
    logger.error('[webhooks/billing] Verified event could not be handled', {
      error:
        (cause?.message ?? (err instanceof Error ? err.message : String(err))) +
        (cause?.code ? ` (${cause.code})` : ''),
    });
    return NextResponse.json({ error: 'Webhook processing failed' }, { status: 500 });
  }
};
