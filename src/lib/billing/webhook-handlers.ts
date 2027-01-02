import { captureServerEvent } from '@/lib/analytics/posthog-server';
import { logger } from '@/lib/utils/logger';

import { fetchPlanAmount, resolvePlanFromRazorpayPlanId } from './plans';
import {
  revertSubscriptionToFree,
  upsertSubscriptionFromRazorpay,
  type RazorpaySubscriptionSnapshot,
} from './subscriptions';

import type { SubscriptionStatus } from '@/lib/db/schema/subscriptions';

/**
 * The subscription entity as Razorpay actually sends it.
 *
 * Written out rather than imported because the SDK's type is the *request* shape
 * for `subscriptions.create`, not the webhook payload. Several fields that matter
 * here (`notes`, `plan_id`, `current_start`) are optional or absent there, so
 * importing it would compile and then be wrong at runtime.
 *
 * Timestamps are Unix seconds and may be null. `current_start`/`current_end` are
 * null until the mandate is authorised, which is exactly the window where a
 * `subscription.authenticated` event arrives.
 */
export type RazorpaySubscriptionEntity = {
  id: string;
  plan_id: string;
  status: string;
  /**
   * Optional as well as nullable. The SDK omits these on a freshly created
   * subscription rather than sending null, so `number | null` was a lie that
   * happened to work because the webhook payload is parsed from JSON where the
   * field is absent-but-defined. The route passes the SDK object directly.
   */
  current_start?: number | null;
  current_end?: number | null;
  ended_at?: number | null;
  start_at?: number | null;
  quantity?: number;
  /**
   * Razorpay sends an object here from the webhook but the SDK types it as
   * `IMap<string | number>`, and an empty value arrives as `[]` rather than `{}`.
   * All three shapes have to be survivable, which is why every reader checks.
   */
  notes?: Record<string, string | number | null> | unknown[];
  customer_id?: string | null;
};

export type RazorpayWebhookPayload = {
  event: string;
  payload: {
    subscription?: { entity: RazorpaySubscriptionEntity };
    payment?: { entity: { amount?: number; currency?: string; id?: string } };
  };
};

/**
 * Maps Razorpay's subscription vocabulary onto our narrower local enum.
 *
 * The two are not the same set, and three of the mappings carry a decision:
 *
 *   - `created` and `authenticated` mean the customer has authorised the mandate
 *     but the first charge may not have settled. Mapped to `trialing` rather than
 *     `active` so `checkAiChatRateLimit` and anything else reading `status` alone
 *     does not treat an unsettled mandate as a paying customer. The plan upgrade
 *     happens on `activated` / `charged`.
 *   - `pending` is a failed charge that Razorpay is still retrying → `past_due`.
 *     Access continues while retries run, which is the point of a dunning window.
 *   - `halted` means every retry was exhausted. There is no honest `past_due` here,
 *     so it maps to `expired`; the caller downgrades the plan on this event rather
 *     than leaving a dead card on a paid plan.
 */
export const mapRazorpayStatus = (status: string): SubscriptionStatus => {
  switch (status) {
    case 'active':
      return 'active';
    case 'created':
    case 'authenticated':
      return 'trialing';
    case 'pending':
      return 'past_due';
    case 'halted':
    case 'expired':
      return 'expired';
    case 'cancelled':
      return 'cancelled';
    case 'completed':
      return 'expired';
    default:
      logger.warn('[billing/webhook] Unmapped Razorpay subscription status', { status });
      return 'past_due';
  }
};

/** Razorpay sends Unix seconds; null and 0 both mean "not set". */
const fromUnix = (value: number | null | undefined): Date | null =>
  typeof value === 'number' && value > 0 ? new Date(value * 1000) : null;

/**
 * Resolves which of our users a Razorpay subscription belongs to.
 *
 * `notes.userId` is set at creation (`createCheckout`) and Razorpay echoes it
 * back. Razorpay can send `notes` as an empty array when nothing was set, so the
 * shape is checked rather than assumed.
 */
export const resolveUserIdFromNotes = (entity: RazorpaySubscriptionEntity): string | null => {
  const notes = entity.notes;
  if (!notes || Array.isArray(notes)) return null;

  const userId = notes.userId;
  return typeof userId === 'string' && userId.length > 0 ? userId : null;
};

const buildSnapshot = async (
  userId: string,
  entity: RazorpaySubscriptionEntity,
  payment: { amount?: number; currency?: string } | undefined
): Promise<RazorpaySubscriptionSnapshot | null> => {
  const resolved = resolvePlanFromRazorpayPlanId(entity.plan_id);
  if (!resolved) {
    logger.warn('[billing/webhook] Subscription plan does not match any configured plan', {
      planId: entity.plan_id,
    });
    return null;
  }

  const status = mapRazorpayStatus(entity.status);

  /**
   * Where the price comes from, and why it is not just the payment.
   *
   * `subscription.authenticated` and `subscription.activated` fire around the
   * mandate authorisation, and neither payload includes a `payment` object — the
   * first charge may not have settled yet. Taking the amount only from
   * `payload.payload.payment` therefore wrote `priceAmount = 0` for every upgrade
   * that arrived on `activated`, which is the number the billing screen renders.
   * Found by driving a real subscription through the chain on 2027-01-02.
   *
   * So the payment wins when present (it is the amount actually charged), and the
   * plan's own price is the fallback. The plan price is authoritative: it is what
   * Razorpay bills against, and plans are immutable.
   */
  const charged = payment?.amount ? payment.amount / 100 : null;
  const fallback = charged === null ? await fetchPlanAmount(entity.plan_id) : null;

  return {
    userId,
    plan: resolved.plan,
    billingCycle: resolved.billingCycle,
    status,
    providerCustomerId: entity.customer_id ?? null,
    providerSubscriptionId: entity.id,
    priceAmount: charged ?? fallback?.amount ?? 0,
    currency: (payment?.currency ?? fallback?.currency ?? 'INR').toUpperCase(),
    currentPeriodStart: fromUnix(entity.current_start),
    currentPeriodEnd: fromUnix(entity.current_end),
    /**
     * Razorpay has no `cancel_at_period_end` flag on the entity. A cancellation
     * that takes effect at cycle end shows up as a scheduled change, and the
     * subscription stays `active` until it fires — at which point
     * `subscription.cancelled` arrives. So the flag is derived: a cancelled
     * subscription that still has a future `current_end` is cancelling at period
     * end; anything else is not pending cancellation.
     */
    cancelAtPeriodEnd:
      status === 'cancelled' &&
      typeof entity.current_end === 'number' &&
      entity.current_end * 1000 > Date.now(),
    trialEndsAt: null,
    canceledAt: status === 'cancelled' ? fromUnix(entity.ended_at) : null,
  };
};

/**
 * Events that grant or maintain paid access.
 *
 * `subscription.charged` is the renewal event and is included deliberately: a
 * subscription can be `active` for a month without a `charged` event (the
 * authorisation payment), and the period end only advances on a charge. Handling
 * both keeps `currentPeriodEnd` honest, which is what the billing screen shows.
 */
const UPSERT_EVENTS = new Set([
  'subscription.authenticated',
  'subscription.activated',
  'subscription.charged',
  'subscription.updated',
  'subscription.pending',
]);

/**
 * What a webhook event should do, as a pure decision.
 *
 * Extracted so it can be tested without a database or a live account, and because
 * the three outcomes are the whole contract: `upsert` grants or maintains access,
 * `end` takes it away, and `ignore` must still answer 200 - Razorpay retries any
 * non-2xx, so an unhandled type reported as an error becomes a retry loop for an
 * event that will never be processable.
 */
export type RazorpayEventAction = 'upsert' | 'end' | 'ignore';

export const classifyRazorpayEvent = (event: string): RazorpayEventAction => {
  if (UPSERT_EVENTS.has(event)) return 'upsert';
  if (ENDING_EVENTS.has(event)) return 'end';
  return 'ignore';
};

const handleSubscriptionUpserted = async (payload: RazorpayWebhookPayload): Promise<void> => {
  const entity = payload.payload.subscription?.entity;
  if (!entity) {
    logger.error('[billing/webhook] Subscription event without a subscription entity', {
      event: payload.event,
    });
    return;
  }

  const userId = resolveUserIdFromNotes(entity);
  if (!userId) {
    logger.error('[billing/webhook] Subscription event without a resolvable userId', {
      subscriptionId: entity.id,
    });
    return;
  }

  const snapshot = await buildSnapshot(userId, entity, payload.payload.payment?.entity);
  if (!snapshot) return;

  await upsertSubscriptionFromRazorpay(snapshot);
};

/**
 * Events that end paid access.
 *
 * `halted` is in this list and is the one worth explaining: it means every retry
 * on a failed charge was exhausted, so the card is dead. Keeping the user on a paid
 * plan because the subscription was never formally cancelled would be granting
 * paid access indefinitely for money that was never collected.
 *
 * `completed` is the natural end of a bounded subscription (all `total_count`
 * cycles billed) and is also an ending, not a cancellation.
 */
const ENDING_EVENTS = new Set([
  'subscription.cancelled',
  'subscription.halted',
  'subscription.completed',
]);

const handleSubscriptionEnded = async (payload: RazorpayWebhookPayload): Promise<void> => {
  const entity = payload.payload.subscription?.entity;
  if (!entity) return;

  const userId = resolveUserIdFromNotes(entity);
  if (!userId) {
    logger.error('[billing/webhook] Ending event without a resolvable userId', {
      subscriptionId: entity.id,
      event: payload.event,
    });
    return;
  }

  await revertSubscriptionToFree(userId);

  captureServerEvent(userId, 'subscription_cancelled', {
    plan: (entity.notes as Record<string, string> | undefined)?.plan ?? 'unknown',
    reason: payload.event,
  });
};

/**
 * Dispatches a verified Razorpay webhook event.
 *
 * Verification happens in the route, before this is called: Razorpay signs the raw
 * body with the webhook secret and the signature is the only proof the request came
 * from them. Nothing here re-checks it, so this function must never be reachable
 * from an unverified path.
 *
 * Unknown events are logged at debug and ignored rather than erroring. Razorpay
 * retries any non-2xx response, and retrying an event we have decided not to handle
 * produces nothing but noise.
 */
export const handleRazorpayWebhookEvent = async (
  payload: RazorpayWebhookPayload
): Promise<void> => {
  switch (classifyRazorpayEvent(payload.event)) {
    case 'upsert':
      await handleSubscriptionUpserted(payload);
      return;
    case 'end':
      await handleSubscriptionEnded(payload);
      return;
    default:
      logger.debug(`[billing/webhook] Ignoring unhandled event type: ${payload.event}`);
  }
};
