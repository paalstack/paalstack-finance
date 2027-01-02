import { authenticateRequest } from '@/lib/api/auth';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { budgetProgress } from '@/lib/api/reports';
import { handleRouteError, ok } from '@/lib/api/respond';

/**
 * GET /api/reports/budget-progress
 *
 * No query params. The contract proposed `familyId` and `isActive`; both are
 * dropped deliberately. Budgets are read with the same user scope as every other
 * list, and `isActive` would be a filter for rows this endpoint does not return
 * anyway — a progress report on a paused budget is a report nobody opens. Adding
 * them would be two params that change nothing.
 */
export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  try {
    return ok(await budgetProgress(auth.user.id));
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
