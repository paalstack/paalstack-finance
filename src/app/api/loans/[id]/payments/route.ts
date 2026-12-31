import { createLoanPaymentAction } from '@/lib/actions/loan-actions';
import { authenticateRequest, withUser } from '@/lib/api/auth';
import { listLoanPayments } from '@/lib/api/queries';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { created, failure, fromActionResult, handleRouteError, ok } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';

type Context = { params: Promise<{ id: string }> };

/**
 * GET /api/loans/[id]/payments
 *
 * Every payment for the loan, newest first, not a page. A loan has at most a few
 * hundred payments over its life, so a cursor here would be client work for no
 * benefit. If a 30-year daily-paid mortgage makes that false, it becomes paginated.
 *
 * `listLoanPayments` returns `null` when the loan itself is not readable, which is
 * a 404. Filtering payments by `loanId` alone would return an empty list for a
 * stranger, and "no payments" versus "not your loan" are opposite fixes.
 */
export const GET = async (request: Request, context: Context) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  const { id } = await context.params;

  try {
    const payments = await listLoanPayments(auth.user.id, id);
    if (payments === null) return failure(404, ERROR_CODES.NOT_FOUND, 'Loan not found');
    return ok(payments);
  } catch (error) {
    return handleRouteError(error);
  }
};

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
