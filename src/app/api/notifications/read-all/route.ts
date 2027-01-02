import { authenticateRequest } from '@/lib/api/auth';
import { markAllNotificationsRead } from '@/lib/api/notifications';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { handleRouteError, ok } from '@/lib/api/respond';

/**
 * POST /api/notifications/read-all
 *
 * Returns `{ updated: n }`. The count is what changed, not what exists: a client
 * showing a badge of 4 that gets `updated: 0` learns its badge was stale, which is
 * more useful than a bare 204.
 *
 * No idempotency key. Marking read twice is the same state, so a retry is harmless
 * by construction — the reason money writes need a key is that repeating them
 * changes a balance.
 */
export const POST = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  try {
    return ok({ updated: await markAllNotificationsRead(auth.user.id) });
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
