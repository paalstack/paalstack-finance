import { authenticateRequest } from '@/lib/api/auth';
import { unreadCount } from '@/lib/api/notifications';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { handleRouteError, ok } from '@/lib/api/respond';

/**
 * GET /api/notifications/unread-count
 *
 * Its own endpoint rather than a field on the list, because it is the one number a
 * client polls for a badge. Polling the list to count it means transferring twenty
 * full rows to read one integer, on a schedule.
 */
export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  try {
    return ok({ count: await unreadCount(auth.user.id) });
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
