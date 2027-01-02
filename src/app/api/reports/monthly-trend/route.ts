import { z } from 'zod';

import { authenticateRequest } from '@/lib/api/auth';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { monthlyTrend } from '@/lib/api/reports';
import { failure, handleRouteError, ok } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';

/**
 * GET /api/reports/monthly-trend
 *
 * `months` is capped at 24 rather than clamped. A client asking for 240 months
 * wants something this endpoint cannot give, and silently returning 24 would hide
 * that; 422 with the cap in the message is actionable.
 */

const querySchema = z.object({
  months: z.coerce.number().int().min(1).max(24).default(6),
});

export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  const url = new URL(request.url);
  const parsed = querySchema.safeParse(Object.fromEntries(url.searchParams));

  if (!parsed.success) {
    return failure(
      422,
      ERROR_CODES.VALIDATION_ERROR,
      parsed.error.issues[0]?.message ?? 'Invalid query parameters',
      parsed.error.issues
    );
  }

  try {
    return ok(await monthlyTrend(auth.user.id, parsed.data.months));
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
