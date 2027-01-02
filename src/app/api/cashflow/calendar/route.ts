import { authenticateRequest } from '@/lib/api/auth';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { failure, handleRouteError, ok } from '@/lib/api/respond';
import { loadCalendarMonth, parseMonthParam } from '@/lib/cashflow/calendar-query';
import { ERROR_CODES } from '@/lib/utils/error';

/**
 * GET /api/cashflow/calendar?month=YYYY-MM
 *
 * Every EMI, card payment, bill, rent and SIP for one month, as dated rows.
 *
 * `month` is optional and defaults to this month in the user's own day, which is
 * what the screen opens on. An invalid month is a 422 naming the format rather than
 * a 500 from a date parser.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  const url = new URL(request.url);
  const parsed = parseMonthParam(url.searchParams.get('month'));

  if (!parsed.ok) {
    return failure(
      422,
      ERROR_CODES.VALIDATION_ERROR,
      'month must be YYYY-MM, for example 2027-01.'
    );
  }

  try {
    return ok(await loadCalendarMonth(auth.user.id, { month: parsed.month ?? undefined }));
  } catch (error) {
    return handleRouteError(error);
  }
};
