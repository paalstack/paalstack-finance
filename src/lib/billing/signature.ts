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
