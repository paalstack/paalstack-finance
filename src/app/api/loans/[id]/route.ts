import { updateLoanAction } from '@/lib/actions/loan-actions';
import { authenticateRequest, withUser } from '@/lib/api/auth';
import { findLoan } from '@/lib/api/queries';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { failure, fromActionResult, handleRouteError, ok } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';

type Context = { params: Promise<{ id: string }> };

export const GET = async (request: Request, context: Context) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  const { id } = await context.params;

  try {
    const row = await findLoan(auth.user.id, id);
    if (!row) return failure(404, ERROR_CODES.NOT_FOUND, 'Loan not found');
    return ok(row);
  } catch (error) {
    return handleRouteError(error);
  }
};

export const PATCH = async (request: Request, context: Context) => {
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
    const result = await withUser(auth, () => updateLoanAction({ ...(body as object), id }));
    if (!result.success) return fromActionResult(result);
    return ok(result.data);
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
