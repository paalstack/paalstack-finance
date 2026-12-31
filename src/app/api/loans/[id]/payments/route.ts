import { createLoanPaymentAction } from '@/lib/actions/loan-actions';
import { authenticateRequest, withUser } from '@/lib/api/auth';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { failure, fromActionResult, handleRouteError, created } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';

type Context = { params: Promise<{ id: string }> };

/**
 * POST /api/loans/[id]/payments
 *
 * A loan payment writes a transaction and moves the account balance, so it goes
 * through `createLoanPaymentAction` for the same reason every other write does:
 * the balance effect and the ownership check live there.
 */
export const POST = async (request: Request, context: Context) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const { id } = await context.params;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return failure(400, ERROR_CODES.VALIDATION_ERROR, 'Request body must be valid JSON');
  }

  try {
    const result = await withUser(auth, () => createLoanPaymentAction(id, body as never));
    if (!result.success) return fromActionResult(result);
    return created(result.data);
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
