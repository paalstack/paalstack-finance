import { failure, handleRouteError, ok } from '@/lib/api/respond';
import { produceBounceAlerts } from '@/lib/cashflow/bounce-alerts';
import { env } from '@/lib/env';
import { ERROR_CODES } from '@/lib/utils/error';
import { logger } from '@/lib/utils/logger';

/**
 * GET /api/cron/bounce
 *
 * The bounce-risk sweep, on its own schedule.
 *
 * It also runs at the end of `/api/cron/recurring`, which is the path that matters
 * because that is where the balances were just changed. This endpoint exists for the
 * case where the recurring run is skipped: a day with no due schedules still needs the
 * risk check, and a risk that appears because of a balance change the cron did not
 * cause (a user recording a payment) is only caught by a second sweep.
 *
 * Same shared secret, same reasoning as every other cron: it writes a row per user and
 * tells them their money is about to fail.
 */
export const runtime = 'nodejs';
export const maxDuration = 300;
export const dynamic = 'force-dynamic';

export const GET = async (request: Request) => {
  if (!env.CRON_SECRET) {
    return failure(
      503,
      ERROR_CODES.EXTERNAL_SERVICE_ERROR,
      'Scheduled alerts are not configured. Set CRON_SECRET, and configure the cron in vercel.json.'
    );
  }

  const header = request.headers.get('authorization');
  const bearer = header?.toLowerCase().startsWith('bearer ')
    ? header.slice('bearer '.length).trim()
    : null;

  if (bearer !== env.CRON_SECRET) {
    logger.warn('Rejected a bounce cron call with a bad or missing secret');
    return failure(401, ERROR_CODES.UNAUTHORIZED, 'Unauthorized');
  }

  try {
    return ok(await produceBounceAlerts());
  } catch (error) {
    logger.error('Bounce alert cron run failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return handleRouteError(error);
  }
};
