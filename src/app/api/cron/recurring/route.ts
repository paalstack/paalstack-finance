import { failure, handleRouteError, ok } from '@/lib/api/respond';
import { produceBounceAlerts } from '@/lib/cashflow/bounce-alerts';
import { env } from '@/lib/env';
import { produceNotifications } from '@/lib/notifications/producers';
import { postDueRecurringTransactions } from '@/lib/recurring/post-due';
import { ERROR_CODES } from '@/lib/utils/error';
import { logger } from '@/lib/utils/logger';

/**
 * GET /api/cron/recurring
 *
 * Posts every recurring transaction that has come due, then runs the notification
 * producers. Vercel Cron calls this on a schedule; the same endpoint is safe to curl
 * by hand because every post is idempotent per (schedule, period) and every
 * notification is deduplicated on a stable key.
 *
 * Both jobs share one endpoint on purpose. Vercel's Hobby plan allows two cron jobs
 * and this project already uses one, so a second schedule would be a plan upgrade
 * rather than a design improvement. They also share a reason to run: a recurring
 * post changes account balances, which is exactly what the low-balance producer
 * reads, so running the producers after the posts means they see the new numbers
 * instead of yesterday's.
 *
 * **Why this is not a Server Action.** Actions require a session, and this runs
 * with nobody logged in. It is the only write path in the codebase entered
 * without a user, so the authorisation is the shared secret and the ownership
 * checks live inside the post itself.
 *
 * **Why it returns 503 rather than running unprotected.** A missing `CRON_SECRET`
 * is a misconfiguration. An endpoint that posts money on an unauthenticated GET
 * when the secret is unset is worse than an endpoint that does nothing, so it
 * refuses and says what to set.
 *
 * `GET` and not `POST` because Vercel Cron only issues GET. That makes it
 * link-prefetchable in principle, which is exactly why the secret is checked
 * before anything else happens.
 */

export const runtime = 'nodejs';

/**
 * Posting a backlog is a write loop, so it needs more than the default. Bounded
 * by `MAX_CATCH_UP_PERIODS` per schedule and a schedule limit per run, so this is
 * a ceiling and not an expectation.
 */
export const maxDuration = 300;
export const dynamic = 'force-dynamic';

export const GET = async (request: Request) => {
  if (!env.CRON_SECRET) {
    return failure(
      503,
      ERROR_CODES.EXTERNAL_SERVICE_ERROR,
      'Scheduled recurring posts are not configured. Set CRON_SECRET, and configure the cron in vercel.json.'
    );
  }

  const header = request.headers.get('authorization');
  const bearer = header?.toLowerCase().startsWith('bearer ')
    ? header.slice('bearer '.length).trim()
    : null;

  if (bearer !== env.CRON_SECRET) {
    // 401 with no detail: a caller guessing the secret learns nothing about
    // whether it is close, and the log records the attempt instead.
    logger.warn('Rejected a cron call with a bad or missing secret');
    return failure(401, ERROR_CODES.UNAUTHORIZED, 'Unauthorized');
  }

  try {
    const outcome = await postDueRecurringTransactions();

    const posted = outcome.results.reduce((total, r) => total + r.posted.length, 0);
    const skipped = outcome.results.reduce((total, r) => total + r.skipped.length, 0);
    const capped = outcome.results.filter((r) => r.capped).length;

    /**
     * Producers run after the posts and outside their try/catch.
     *
     * Outside because a notification failure must not lose the record of what was
     * posted: `produceNotifications` isolates each producer and reports failures in
     * its own outcome, so the response can carry both results honestly. If this threw,
     * the caller would see a 500 for a run that did post transactions.
     */
    const notificationsOutcome = await produceNotifications();

    /**
     * The bounce-risk alert runs last, because it is the one that reads the balances
     * the posts above just changed.
     *
     * A debit that will fail is the highest-value alert this product sends, so it is
     * deliberately after everything that can change a balance and outside the
     * recurring run's own error handling: a failure there must not lose the record of
     * what was posted.
     */
    const bounceOutcome = await produceBounceAlerts();

    /**
     * A run that posted nothing and considered nothing is still a 200.
     *
     * It is the normal case most of the time: the cron fires daily and most days have
     * nothing due. Reporting that as an error would make every monitor permanently red
     * and train everyone to ignore it.
     */
    return ok({
      today: outcome.today,
      considered: outcome.considered,
      posted,
      skipped,
      cappedSchedules: capped,
      failures: outcome.failures,
      results: outcome.results,
      notifications: notificationsOutcome,
      bounceAlerts: bounceOutcome,
    });
  } catch (error) {
    logger.error('Recurring cron run failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return handleRouteError(error);
  }
};
