import { z } from 'zod';

import { authenticateRequest } from '@/lib/api/auth';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { failure, handleRouteError, ok } from '@/lib/api/respond';
import { buildHomeSummary } from '@/lib/cashflow/home';
import { ERROR_CODES } from '@/lib/utils/error';
import { logger } from '@/lib/utils/logger';

/**
 * GET /api/cashflow/home
 *
 * The four numbers and the one action, in one response.
 *
 * Its own endpoint rather than an extra field on `/api/dashboard/summary`, because
 * that endpoint is the historical four-figure summary (balance, income, expenses,
 * savings) and this one is a forecast. Bolting a forecast onto the old payload would
 * mean every existing client paying for it, and the old endpoint's contract would
 * quietly grow a shape it was never designed for.
 *
 * No query parameters. The user's own settings decide the horizon, the buffer and
 * the warning window, so a client that passed its own would be overriding a choice
 * the user made on the settings screen. A mobile client that wants a different
 * horizon changes the setting.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  try {
    return ok(await buildHomeSummary(auth.user.id));
  } catch (error) {
    /**
     * A failure here must not read as "you have no money".
     *
     * The home screen is the first thing a user sees, and a 500 that the client
     * renders as a zero balance would be the most alarming bug this app could ship.
     * Logged with the user id so it can be traced, and returned as an error
     * envelope the client is expected to show as an error rather than as numbers.
     */
    logger.error('Could not build the cash-flow home summary', {
      userId: auth.user.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return handleRouteError(error);
  }
};

/**
 * POST /api/cashflow/home
 *
 * Not implemented, and says so.
 *
 * A "what if I spend this" preview is a real feature and is deliberately absent
 * until the settings row can persist a scenario: an endpoint that computed a
 * hypothetical and threw it away would be a number nobody could come back to. A 501
 * that names the gap is better than a 404 that makes a client think it used the
 * wrong path.
 */
export const POST = () =>
  failure(
    501,
    ERROR_CODES.VALIDATION_ERROR,
    'Scenario previews are not built yet. GET this endpoint for the current forecast.'
  );

export const querySchema = z.object({}).strict();
