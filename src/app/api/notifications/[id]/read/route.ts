import { authenticateRequest } from '@/lib/api/auth';
import { markNotificationRead } from '@/lib/api/notifications';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { failure, handleRouteError, ok } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';

type Context = { params: Promise<{ id: string }> };

/**
 * PATCH /api/notifications/[id]/read
 *
 * 404 for both "no such notification" and "not yours", so the response cannot be
 * used to confirm that another user's notification id exists.
 */
export const PATCH = async (request: Request, context: Context) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const { id } = await context.params;

  try {
    const row = await markNotificationRead(auth.user.id, id);
    if (!row) return failure(404, ERROR_CODES.NOT_FOUND, 'Notification not found');

    return ok({ id: row.id, isRead: row.isRead, readAt: row.readAt });
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
