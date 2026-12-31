import { createRecurringTransactionAction } from '@/lib/actions/recurring-transaction-actions';
import { authenticateRequest, withUser } from '@/lib/api/auth';
import { listRecurringTransactions } from '@/lib/api/queries';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { created, failure, fromActionResult, handleRouteError, ok } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';

export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  try {
    return ok(await listRecurringTransactions(auth.user.id));
  } catch (error) {
    return handleRouteError(error);
  }
};

export const POST = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return failure(400, ERROR_CODES.VALIDATION_ERROR, 'Request body must be valid JSON');
  }

  try {
    const result = await withUser(auth, () => createRecurringTransactionAction(body as never));
    if (!result.success) return fromActionResult(result);
    return created(result.data, `/api/recurring-transactions/${result.data.id}`);
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
