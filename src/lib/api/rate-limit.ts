import { NextResponse } from 'next/server';

import { checkRateLimit } from '@/lib/utils/rate-limit';
import { type ApiErrorResponse } from '@/types';

/**
 * Rate limiting for the REST surface.
 *
 * Two different things need limiting and they fail differently:
 *
 *   - A write moves a balance and costs a round trip. A runaway client loop (a
 *     retry storm, a broken offline queue replaying on every reconnect) can post
 *     hundreds of transactions in a minute. That is not an attack, it is a bug,
 *     and the fix is to stop it at the door.
 *   - A read is cheap per call, but the list endpoints scan `transactions`. An
 *     unthrottled client polling every 100ms is a self-inflicted load test.
 *
 * The key is the authenticated user id, not the IP. An IP is shared by a whole
 * household behind one NAT and changes constantly on mobile data, so it both
 * over-limits innocent users and lets one bad actor hide behind a rotating
 * address. By the time this runs the caller is authenticated, so the user id is
 * the honest identity.
 *
 * In Postgres, through `lib/utils/rate-limit.ts`. That module's header explains
 * the mechanism; what matters here is the consequence for this file: the limiter
 * is shared across instances, so these numbers are the real ceiling rather than
 * the ceiling times the number of running processes. A limiter that could not be
 * shared would have made every number below a decoration on a serverless deploy.
 */

export type LimitName = 'read' | 'write';

/**
 * Per-minute ceilings.
 *
 * `write: 60` is one per second sustained. A person logging expenses cannot
 * exceed that, and a voice session batching ten transactions in a minute is
 * still well inside it. `read: 300` allows a five-per-second poll, already more
 * than any sane mobile client needs.
 */
const LIMITS: Record<LimitName, { limit: number; windowMs: number }> = {
  read: { limit: 300, windowMs: 60_000 },
  write: { limit: 60, windowMs: 60_000 },
};

/**
 * Returns a 429 response when the caller is over the limit, or `null` to
 * continue.
 *
 * Returning a response rather than throwing keeps the check at the top of each
 * handler where it is visible, and means a handler cannot accidentally swallow
 * the limit by catching it as a domain error.
 *
 * `Retry-After` is sent in seconds because that is what the header means. A
 * client that ignores it retries into another 429, which is its problem; one
 * that reads it can back off correctly.
 */
export const enforceRateLimit = async (
  userId: string,
  name: LimitName
): Promise<NextResponse<ApiErrorResponse> | null> => {
  const { limit, windowMs } = LIMITS[name];
  const result = await checkRateLimit(`api:${name}:${userId}`, limit, windowMs);

  if (result.allowed) return null;

  const retryAfter = Math.max(1, Math.ceil(result.retryAfterMs / 1000));

  return NextResponse.json(
    {
      success: false,
      error: {
        code: 'RATE_LIMITED',
        message: `Too many requests. Try again in ${retryAfter} second${retryAfter === 1 ? '' : 's'}.`,
      },
    },
    { status: 429, headers: { 'Retry-After': String(retryAfter) } }
  );
};

/**
 * Consumes one unit of a budget without building a response.
 *
 * `enforceRateLimit` returns a `NextResponse`, which is right for a route handler
 * and useless for an MCP tool: the tool has to throw so the SDK can turn it into
 * an `isError` result. Both paths share the same `LIMITS` table through this
 * function, so the REST surface and the MCP surface cannot drift to different
 * ceilings for the same action.
 *
 * Returns the number of seconds to wait when the caller is over budget, or `null`
 * when the call may proceed.
 */
export const consumeRateLimit = async (userId: string, name: LimitName): Promise<number | null> => {
  const { limit, windowMs } = LIMITS[name];
  const result = await checkRateLimit(`api:${name}:${userId}`, limit, windowMs);

  if (result.allowed) return null;
  return Math.max(1, Math.ceil(result.retryAfterMs / 1000));
};
