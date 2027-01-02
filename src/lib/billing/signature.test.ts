import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { verifyCheckoutSignature, verifyWebhookSignature } from './signature';

/**
 * Signature verification, tested without a network or a Razorpay account.
 *
 * This is the only thing standing between the internet and a handler that grants
 * paid plans, so the tests are written as an attacker's checklist rather than as a
 * happy path:
 *
 *   - a correct signature passes;
 *   - a body changed by one byte fails;
 *   - the *parsed and re-serialised* body fails, which is the mistake that breaks
 *     most real integrations;
 *   - the two secrets are not interchangeable.
 */

const SECRET = 'test_webhook_secret_value';
const KEY_SECRET = 'test_api_key_secret';

const sign = (body: string, secret: string): string =>
  createHmac('sha256', secret).update(body).digest('hex');

describe('verifyWebhookSignature', () => {
  const body = JSON.stringify({ event: 'subscription.charged', payload: { id: 'sub_1' } });

  it('accepts a signature over the exact body', () => {
    expect(
      verifyWebhookSignature({ rawBody: body, signature: sign(body, SECRET), secret: SECRET })
    ).toBe(true);
  });

  it('rejects a body that changed by one byte', () => {
    const tampered = body.replace('sub_1', 'sub_2');
    expect(
      verifyWebhookSignature({ rawBody: tampered, signature: sign(body, SECRET), secret: SECRET })
    ).toBe(false);
  });

  it('rejects a re-serialised body even when the JSON is equivalent', () => {
    /**
     * The failure this exists to catch. `JSON.parse` then `JSON.stringify` produces
     * different bytes - here the key order flips - so a handler that parsed the body
     * before verifying would reject every genuine webhook. Testing it means the
     * comment in the route is enforced rather than asserted.
     */
    const reserialised = JSON.stringify({
      payload: { id: 'sub_1' },
      event: 'subscription.charged',
    });

    expect(reserialised).not.toBe(body);
    expect(
      verifyWebhookSignature({
        rawBody: reserialised,
        signature: sign(body, SECRET),
        secret: SECRET,
      })
    ).toBe(false);
  });

  it('rejects a signature made with the API key secret instead of the webhook secret', () => {
    expect(
      verifyWebhookSignature({
        rawBody: body,
        signature: sign(body, KEY_SECRET),
        secret: SECRET,
      })
    ).toBe(false);
  });

  it('rejects an empty or malformed signature without throwing', () => {
    /** `timingSafeEqual` throws on a length mismatch, so this is the guard for it. */
    expect(verifyWebhookSignature({ rawBody: body, signature: '', secret: SECRET })).toBe(false);
    expect(verifyWebhookSignature({ rawBody: body, signature: 'short', secret: SECRET })).toBe(
      false
    );
  });
});

describe('verifyCheckoutSignature', () => {
  const paymentId = 'pay_TEST123';
  const subscriptionId = 'sub_TEST456';
  const message = `${paymentId}|${subscriptionId}`;

  it('accepts a signature over "payment_id|subscription_id"', () => {
    expect(
      verifyCheckoutSignature({
        paymentId,
        subscriptionId,
        signature: sign(message, KEY_SECRET),
        secret: KEY_SECRET,
      })
    ).toBe(true);
  });

  it('rejects a signature for a different subscription', () => {
    /**
     * The attack this closes: a genuine triple for a cheap plan, replayed with the
     * subscription id swapped for an expensive one. The signature covers both ids, so
     * changing either invalidates it.
     */
    expect(
      verifyCheckoutSignature({
        paymentId,
        subscriptionId: 'sub_SOMEONE_ELSE',
        signature: sign(message, KEY_SECRET),
        secret: KEY_SECRET,
      })
    ).toBe(false);
  });

  it('rejects the webhook secret used in place of the key secret', () => {
    expect(
      verifyCheckoutSignature({
        paymentId,
        subscriptionId,
        signature: sign(message, SECRET),
        secret: KEY_SECRET,
      })
    ).toBe(false);
  });

  /**
   * Rotation, which is a real window rather than an edge case.
   *
   * Razorpay can keep two secrets valid for 24 hours and signs with whichever is
   * primary. A deployment that has been handed the new secret but is still inside
   * that window rejects genuine callbacks it should accept. Found on 2027-01-02
   * when a real payment's callback arrived with a signature this code could not
   * reproduce against the secret it held.
   */
  describe('during a secret rotation', () => {
    const oldSecret = 'previous_secret_value';

    it('accepts a callback signed with the outgoing secret', () => {
      expect(
        verifyCheckoutSignature({
          paymentId,
          subscriptionId,
          signature: sign(message, oldSecret),
          secret: KEY_SECRET,
          previousSecret: oldSecret,
        })
      ).toBe(true);
    });

    it('accepts a callback signed with the current secret', () => {
      expect(
        verifyCheckoutSignature({
          paymentId,
          subscriptionId,
          signature: sign(message, KEY_SECRET),
          secret: KEY_SECRET,
          previousSecret: oldSecret,
        })
      ).toBe(true);
    });

    it('still rejects a signature from neither secret', () => {
      /**
       * Accepting two secrets must not become accepting anything. This is the
       * assertion that keeps the fallback from weakening the check.
       */
      expect(
        verifyCheckoutSignature({
          paymentId,
          subscriptionId,
          signature: sign(message, 'some_third_secret'),
          secret: KEY_SECRET,
          previousSecret: oldSecret,
        })
      ).toBe(false);
    });

    it('ignores a previousSecret that equals the current one', () => {
      expect(
        verifyCheckoutSignature({
          paymentId,
          subscriptionId,
          signature: sign(message, 'nope'),
          secret: KEY_SECRET,
          previousSecret: KEY_SECRET,
        })
      ).toBe(false);
    });
  });
});
