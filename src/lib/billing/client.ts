import Razorpay from 'razorpay';

import { env } from '@/lib/env';
import { ExternalServiceError } from '@/lib/utils/error';

/**
 * True when both halves of the API credential are present.
 *
 * Both, not just the secret: Razorpay authenticates with HTTP basic auth, so a
 * key id without a secret produces a 401 from every call rather than a clear
 * failure at startup. Checking both means "billing is configured" means what it
 * says.
 */
export const isBillingEnabled = (): boolean =>
  Boolean(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);

let client: Razorpay | null = null;

/**
 * Lazily-created Razorpay client.
 *
 * Lazy for the same reason as the AI and Supabase clients: a module-scope client
 * would make every import of `lib/billing` a startup dependency on a credential
 * that most requests never touch, and would throw during `next build` where the
 * env is absent.
 *
 * Callers on a user-facing path should check `isBillingEnabled()` first and
 * degrade with their own message; this throws so a missed check fails loudly
 * rather than silently doing nothing.
 */
export const getRazorpayClient = (): Razorpay => {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
    throw new ExternalServiceError(
      'Razorpay',
      'Billing is not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to enable it.'
    );
  }

  client ??= new Razorpay({ key_id: env.RAZORPAY_KEY_ID, key_secret: env.RAZORPAY_KEY_SECRET });
  return client;
};
