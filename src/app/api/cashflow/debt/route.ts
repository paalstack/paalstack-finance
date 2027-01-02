import { authenticateRequest } from '@/lib/api/auth';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { failure, handleRouteError, ok } from '@/lib/api/respond';
import { loadAmortisation, loadDebtPlan } from '@/lib/cashflow/debt-query';
import { ERROR_CODES } from '@/lib/utils/error';

/**
 * GET /api/cashflow/debt
 *
 * The payoff order and the monthly commitment across every open loan.
 *
 * `strategy` is the user's choice between avalanche and snowball, and it is a query
 * parameter rather than a setting because the two answers are meant to be compared
 * side by side on the same screen. Persisting it would hide the difference the moment
 * they picked one.
 *
 * GET /api/cashflow/debt?loanId=<uuid>
 *
 * The amortisation table for one loan. A separate shape rather than a field on the
 * plan, because a five-year loan is 60 rows and the plan screen does not need them.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  const url = new URL(request.url);
  const loanId = url.searchParams.get('loanId');
  const strategyParam = url.searchParams.get('strategy');

  if (strategyParam !== null && strategyParam !== 'avalanche' && strategyParam !== 'snowball') {
    return failure(422, ERROR_CODES.VALIDATION_ERROR, 'strategy must be avalanche or snowball.');
  }

  try {
    if (loanId) {
      const schedule = await loadAmortisation(auth.user.id, loanId);

      /**
       * 404 rather than an empty table. "That loan is not yours" and "that loan has no
       * instalments" are different answers, and a client that cannot tell them apart
       * shows an empty schedule for somebody else's loan.
       */
      if (!schedule) {
        return failure(404, ERROR_CODES.NOT_FOUND, 'Loan not found');
      }

      return ok(schedule);
    }

    return ok(
      await loadDebtPlan(auth.user.id, {
        strategy: strategyParam === 'snowball' ? 'snowball' : 'avalanche',
      })
    );
  } catch (error) {
    return handleRouteError(error);
  }
};
