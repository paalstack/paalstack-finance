'use client';

import type { CheckoutHandoff } from '@/lib/billing/checkout';

/**
 * Opens the Razorpay Checkout modal and resolves with what it hands back.
 *
 * Razorpay Checkout is not a redirect and not an npm package: it is a script you
 * load from their CDN, which puts a `Razorpay` constructor on `window`. So this is
 * a loader plus a promise wrapper, and both need care.
 *
 * Three decisions worth naming:
 *
 *   - **The script is loaded on demand, not in the root layout.** Most sessions
 *     never open billing, and a third-party script in `<head>` costs every visitor a
 *     request and a cookie. `loadCheckoutScript` is idempotent and caches the
 *     in-flight promise, so two rapid clicks do not inject it twice.
 *   - **The modal is dismissed on `ondismiss`.** Razorpay fires that when the
 *     customer closes it, and without a handler the promise never settles and the
 *     UI stays disabled forever. It resolves with `null` rather than rejecting,
 *     because a customer changing their mind is not an error.
 *   - **`handler` is not trusted as proof of payment.** It is a browser callback,
 *     so it resolves with the raw triple and the caller posts it to the server for
 *     signature verification. Nothing here decides whether the upgrade happened.
 */

type RazorpayCheckoutResponse = {
  razorpay_payment_id: string;
  razorpay_subscription_id: string;
  razorpay_signature: string;
};

type RazorpayCheckoutOptions = {
  key: string;
  subscription_id: string;
  name: string;
  description: string;
  prefill?: { name?: string | null; email?: string | null };
  theme?: { color?: string };
  handler: (response: RazorpayCheckoutResponse) => void;
  modal?: { ondismiss?: () => void };
};

type RazorpayCheckoutInstance = { open: () => void };

type RazorpayConstructor = new (options: RazorpayCheckoutOptions) => RazorpayCheckoutInstance;

/**
 * Razorpay Checkout puts its constructor on `window`, and the project's lint rules
 * ban `interface` (which global augmentation requires), so the property is read
 * through this narrow view instead of augmenting `Window`. One cast at the point of
 * use beats a `declare global` block the linter rejects.
 */
type WindowWithRazorpay = Window & { Razorpay?: RazorpayConstructor };

const razorpayConstructor = (): RazorpayConstructor | undefined =>
  (window as WindowWithRazorpay).Razorpay;

const CHECKOUT_SCRIPT_SRC = 'https://checkout.razorpay.com/v1/checkout.js';

/** Cached in-flight load, so concurrent callers share one script tag. */
let scriptPromise: Promise<void> | null = null;

const loadCheckoutScript = (): Promise<void> => {
  if (razorpayConstructor()) return Promise.resolve();

  scriptPromise ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = CHECKOUT_SCRIPT_SRC;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      /**
       * The cache is cleared on failure. Leaving a rejected promise cached means
       * every later attempt fails instantly with a network error the customer
       * cannot retry out of without reloading the page.
       */
      scriptPromise = null;
      script.remove();
      reject(new Error('Could not load Razorpay Checkout. Check your connection and try again.'));
    };
    document.body.appendChild(script);
  });

  return scriptPromise;
};

export type CheckoutResult = RazorpayCheckoutResponse | null;

/**
 * Opens Checkout for an already-created subscription.
 *
 * @param handoff what `POST /api/subscriptions/checkout` returned
 * @param planLabel human-readable plan name, shown in the modal
 * @returns the signed triple, or `null` if the customer dismissed the modal
 */
export const openRazorpayCheckout = async (
  handoff: CheckoutHandoff,
  planLabel: string
): Promise<CheckoutResult> => {
  await loadCheckoutScript();

  const RazorpayCheckout = razorpayConstructor();
  if (!RazorpayCheckout) {
    throw new Error('Razorpay Checkout did not load. Check your connection and try again.');
  }

  return new Promise<CheckoutResult>((resolve) => {
    const checkout = new RazorpayCheckout({
      key: handoff.keyId,
      subscription_id: handoff.providerSubscriptionId,
      name: 'Paalstack Finance',
      description: `${planLabel} plan`,
      prefill: {
        name: handoff.prefill.name,
        email: handoff.prefill.email,
      },
      handler: (response) => resolve(response),
      modal: {
        /**
         * Fires on close *after* a successful payment too, in some browsers, so the
         * resolved value has to win. A settled promise ignores a second resolve, and
         * `handler` fires first on success — which is the ordering this relies on.
         */
        ondismiss: () => resolve(null),
      },
    });

    checkout.open();
  });
};
