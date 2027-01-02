import { updateCashflowSettingsAction } from '@/lib/actions/cashflow-settings-actions';
import { authenticateRequest, withUser } from '@/lib/api/auth';
import { readJsonBody } from '@/lib/api/body';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { failure, fromActionResult, handleRouteError, ok } from '@/lib/api/respond';
import { getCashflowSettings } from '@/lib/cashflow/inputs';
import { ERROR_CODES } from '@/lib/utils/error';

/**
 * GET /api/cashflow/settings
 *
 * The user's settings, with the defaults filled in. Never creates the row: a GET that
 * writes is a GET that surprises a cache and fails on a read replica.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  try {
    /**
     * `getCashflowSettings` returns paise, which is what the engines use. The client
     * needs major units to populate a form, so both are sent: `display` for the
     * inputs and the raw paise for anything that compares against the home payload.
     */
    const settings = await getCashflowSettings(auth.user.id);

    return ok({
      ...settings,
      safetyBufferDisplay: (settings.safetyBuffer / 100).toFixed(2),
      lowBalanceThresholdDisplay: (settings.lowBalanceThreshold / 100).toFixed(2),
    });
  } catch (error) {
    return handleRouteError(error);
  }
};

export const PUT = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const read = await readJsonBody(request);
  if (!read.ok) return read.response;

  try {
    const result = await withUser(auth, () => updateCashflowSettingsAction(read.body as never));
    return fromActionResult(result);
  } catch (error) {
    return handleRouteError(error);
  }
};

/**
 * POST is not a second way to save.
 *
 * The resource already exists conceptually for every user, so PUT is the correct
 * verb and a POST that did the same thing would be two code paths to keep in step.
 * Answered explicitly so a client that guessed POST learns why rather than getting a
 * 405 with no body.
 */
export const POST = () =>
  failure(
    405,
    ERROR_CODES.VALIDATION_ERROR,
    'Use PUT to save settings. Settings already exist for every user, so there is nothing to create.'
  );
