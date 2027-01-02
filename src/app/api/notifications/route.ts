import { z } from 'zod';

import { authenticateRequest } from '@/lib/api/auth';
import { listNotifications, notificationCursor } from '@/lib/api/notifications';
import { decodeCursor, paginate, readCursorParams } from '@/lib/api/pagination';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { failure, handleRouteError, ok } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';

/**
 * GET /api/notifications
 *
 * `isRead` accepts `true`/`false` as strings, which is what a query string
 * carries. `z.coerce.boolean()` is deliberately not used: it maps the string
 * "false" to `true`, because a non-empty string is truthy. That bug is silent and
 * would show the user the exact opposite of what they filtered for.
 */

const querySchema = z.object({
  isRead: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => (value === undefined ? undefined : value === 'true')),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).optional(),
});

export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  const url = new URL(request.url);
  const { cursor: rawCursor, limit: rawLimit } = readCursorParams(url);

  const parsed = querySchema.safeParse({
    ...Object.fromEntries(url.searchParams),
    ...(rawLimit !== null ? { limit: rawLimit } : {}),
    ...(rawCursor !== null ? { cursor: rawCursor } : {}),
  });

  if (!parsed.success) {
    return failure(
      422,
      ERROR_CODES.VALIDATION_ERROR,
      parsed.error.issues[0]?.message ?? 'Invalid query parameters',
      parsed.error.issues
    );
  }

  try {
    const { isRead, limit, cursor } = parsed.data;

    const rows = await listNotifications(auth.user.id, {
      isRead,
      limit: limit + 1,
      cursor: cursor ? decodeCursor(cursor) : null,
    });

    const page = paginate(rows, limit, notificationCursor);

    return ok({
      items: page.items,
      nextCursor: page.nextCursor,
      hasNextPage: page.hasNextPage,
      limit,
    });
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
