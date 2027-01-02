import { z } from 'zod';

export const checkoutRequestSchema = z.object({
  plan: z.enum(['pro', 'family']),
  billingCycle: z.enum(['monthly', 'yearly']),
});

export type CheckoutRequestInput = z.infer<typeof checkoutRequestSchema>;

/**
 * The triple Razorpay Checkout hands back to the browser after the customer
 * authorises the mandate.
 *
 * Field names are Razorpay's own (`razorpay_*`), not camelCased to match the rest
 * of the API. The client posts exactly what Checkout gave it, and renaming on the
 * way in would mean the signature verification later compares against a value that
 * has been through a translation layer. Keeping them verbatim makes the payload a
 * direct passthrough of what is signed.
 */
export const checkoutVerifySchema = z.object({
  razorpayPaymentId: z.string().min(1),
  razorpaySubscriptionId: z.string().min(1),
  razorpaySignature: z.string().min(1),
});

export type CheckoutVerifyInput = z.infer<typeof checkoutVerifySchema>;
