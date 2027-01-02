import { z } from 'zod';

import { authenticateRequest } from '@/lib/api/auth';
import { assertReadableFamily } from '@/lib/api/queries';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { dashboardSummary } from '@/lib/api/reports';
import { failure, handleRouteError, ok } from '@/lib/api/respond';
import { getCurrentMonthRange, toISODateString } from '@/lib/utils/date';
import { ERROR_CODES } from '@/lib/utils/error';

/**
 * GET /api/dashboard/summary
 *
 * Defaults to the current month, matching what the web dashboard opens on, so a
 * client that sends no dates gets the same four numbers the user just saw in the
 * browser rather than an all-time total that looks wrong by comparison.
 *
 * `from`/`to` are optional together: sending one alone would give a half-open
 * range, and the honest answer to "from July with no end" is ambiguous. Both or
 * neither.
 */

const querySchema = z
  .object({
    familyId: z.string().uuid('Invalid family').optional(),
    from: z.string().date('Invalid date').optional(),
    to: z.string().date('Invalid date').optional(),
  })
  .refine((data) => (data.from === undefined) === (data.to === undefined), {
    message: 'Provide both from and to, or neither',
    path: ['to'],
  })
  .refine((data) => !data.from || !data.to || data.from <= data.to, {
    message: 'from must not be after to',
    path: ['to'],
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
    const { familyId, from, to } = parsed.data;

    if (familyId) await assertReadableFamily(auth.user.id, familyId);

    const month = getCurrentMonthRange();
    const range = {
      from: from ?? toISODateString(month.from),
      to: to ?? toISODateString(month.to),
    };

    return ok(await dashboardSummary(auth.user.id, range.from, range.to));
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
