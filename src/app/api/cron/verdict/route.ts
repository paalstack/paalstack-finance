import { failure, handleRouteError, ok } from '@/lib/api/respond';
import { generateWeeklyVerdicts } from '@/lib/cashflow/verdict-generator';
import { env } from '@/lib/env';
import { ERROR_CODES } from '@/lib/utils/error';
import { logger } from '@/lib/utils/logger';

/**
 * GET /api/cron/verdict
 *
 * Generates the weekly verdict for every user who wants one.
 *
 * Separate from `/api/cron/recurring` because the two have opposite schedules and
 * different costs. Recurring posts run daily and are free. The verdict runs once a
 * week and costs one model call per user, which is the only metered operation in the
 * product. Sharing an endpoint would mean the expensive job inherits the cheap job's
 * cadence, and the model bill would be seven times what it should be.
 *
 * Same shared-secret authorisation as the other cron: it writes a row per user and
 * spends money per user, so an unauthenticated GET is not acceptable.
 */
export const runtime = 'nodejs';
export const maxDuration = 300;
export const dynamic = 'force-dynamic';

export const GET = async (request: Request) => {
  if (!env.CRON_SECRET) {
    return failure(
      503,
      ERROR_CODES.EXTERNAL_SERVICE_ERROR,
      'Scheduled verdicts are not configured. Set CRON_SECRET, and configure the cron in vercel.json.'
    );
  }

  const header = request.headers.get('authorization');
  const bearer = header?.toLowerCase().startsWith('bearer ')
    ? header.slice('bearer '.length).trim()
    : null;

  if (bearer !== env.CRON_SECRET) {
    logger.warn('Rejected a verdict cron call with a bad or missing secret');
    return failure(401, ERROR_CODES.UNAUTHORIZED, 'Unauthorized');
  }

  try {
    const outcome = await generateWeeklyVerdicts();

    /**
     * A run that generated nothing is a 200.
     *
     * It happens every day that is not the verdict day, and reporting it as an error
     * would make the monitor permanently red. What matters is that the failures are
     * named, so a run that tried and broke is distinguishable from one that had
     * nothing to do.
     */
    return ok(outcome);
  } catch (error) {
    logger.error('Verdict cron run failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return handleRouteError(error);
  }
};
