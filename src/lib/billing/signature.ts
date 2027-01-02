import { createHmac, timingSafeEqual } from 'node:crypto';

import { logger } from '@/lib/utils/logger';

/**
 * Signature checks for the two places Razorpay hands us something to trust.
 *
 * Both are HMAC-SHA256, but over different inputs and with different secrets, and
 * mixing them up fails silently in one direction (a valid webhook rejected) and
 * dangerously in the other (an unsigned callback accepted as payment proof). So they
 * are two named functions rather than one with a flag.
 */

/**
 * Verifies a webhook.
 *
 * The message is the raw request body, byte for byte. This is the single most
 * common way a Razorpay integration breaks: `request.json()` then
 * `JSON.stringify(body)` produces different bytes (key order, whitespace, unicode
 * escaping) and the signature never matches. The route reads `request.text()` and
 * passes that string here.
 *
 * The secret is `RAZORPAY_WEBHOOK_SECRET` from the dashboard, not the API key
 * secret. Razorpay's docs note that a rotated webhook secret invalidates retries of
 * events signed with the old one, which is why this reads the env at call time
 * instead of capturing it.
 */
export const verifyWebhookSignature = ({
  rawBody,
  signature,
  secret,
}: {
  rawBody: string;
  signature: string;
  secret: string;
}): boolean => {
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');

  /**
   * Constant-time compare. A plain `===` on a hex digest leaks how many leading
   * characters matched through timing, which is enough to forge a signature given
   * enough attempts. `timingSafeEqual` throws on a length mismatch, so the lengths
   * are checked first — and a length mismatch is itself a failed verification.
   */
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const actualBuffer = Buffer.from(signature, 'utf8');

  if (expectedBuffer.length !== actualBuffer.length) return false;
  return timingSafeEqual(expectedBuffer, actualBuffer);
};

/**
 * Verifies the browser-side Checkout callback.
 *
 * Razorpay Checkout returns `razorpay_payment_id`, `razorpay_subscription_id` and
 * `razorpay_signature` to the page. The signature is HMAC-SHA256 of
 * `"<payment_id>|<subscription_id>"` keyed with the **API key secret**, which is a
 * different secret from the webhook one.
 *
 * What this proves and what it does not: it proves the triple was produced by
 * Razorpay for this subscription. It does not prove the subscription is active, so
 * the caller still waits for the webhook (or fetches the subscription) before
 * granting access. It exists so the browser gets an immediate, trustworthy answer
 * instead of a spinner.
 */
export const verifyCheckoutSignature = ({
  paymentId,
  subscriptionId,
  signature,
  secret,
  previousSecret,
}: {
  paymentId: string;
  subscriptionId: string;
  signature: string;
  secret: string;
  /**
   * The outgoing secret during a rotation, when one is configured.
   *
   * Razorpay's rotation can keep both secrets valid for 24 hours, and it signs
   * with whichever is primary at the moment of the payment. A deployment holding
   * only the new secret rejects genuine callbacks for as long as the old one is
   * still in play. That is not hypothetical: it happened on 2027-01-02, and the
   * callback arrived with a signature this code could not reproduce.
   */
  previousSecret?: string;
}): boolean => {
  const matches = (candidate: string): boolean => {
    const expected = createHmac('sha256', candidate)
      .update(`${paymentId}|${subscriptionId}`)
      .digest('hex');

    const expectedBuffer = Buffer.from(expected, 'utf8');
    const actualBuffer = Buffer.from(signature, 'utf8');

    if (expectedBuffer.length !== actualBuffer.length) return false;
    return timingSafeEqual(expectedBuffer, actualBuffer);
  };

  if (matches(secret)) return true;

  /**
   * Only checked when the primary fails, so the common path costs one HMAC. An
   * empty or identical `previousSecret` is skipped rather than tried, because
   * comparing a secret against itself tells us nothing and logging it twice is
   * just noise.
   */
  if (previousSecret && previousSecret !== secret) return matches(previousSecret);

  return false;
};

/**
 * Logs why a webhook was rejected without logging the secret or the signature.
 *
 * Kept here rather than in the route so the redaction is in one place: a signature
 * in a log is a replayable credential until the secret rotates, and an env var
 * accidentally interpolated into a message is the usual way one leaks.
 */
export const logSignatureRejection = (context: {
  hasSignature: boolean;
  bodyLength: number;
  secretConfigured: boolean;
}): void => {
  logger.warn('[billing/webhook] Signature verification failed', {
    signatureHeaderPresent: context.hasSignature,
    bodyLength: context.bodyLength,
    webhookSecretConfigured: context.secretConfigured,
  });
};
