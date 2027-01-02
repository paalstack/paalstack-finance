import {
  deleteRecurringTransactionAction,
  postRecurringTransactionNowAction,
  updateRecurringTransactionAction,
} from '@/lib/actions/recurring-transaction-actions';
import { authenticateRequest, withUser } from '@/lib/api/auth';
import { readJsonBody } from '@/lib/api/body';
import { findRecurringTransaction } from '@/lib/api/queries';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { deleted, failure, fromActionResult, handleRouteError, ok } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';

type Context = { params: Promise<{ id: string }> };

export const GET = async (request: Request, context: Context) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  const { id } = await context.params;

  try {
    const row = await findRecurringTransaction(auth.user.id, id);
    if (!row) return failure(404, ERROR_CODES.NOT_FOUND, 'Recurring transaction not found');
    return ok(row);
  } catch (error) {
    return handleRouteError(error);
  }
};

export const PATCH = async (request: Request, context: Context) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const { id } = await context.params;

  const read = await readJsonBody(request);
  if (!read.ok) return read.response;
  const body = read.body;

  try {
    const result = await withUser(auth, () =>
      updateRecurringTransactionAction({ ...(body as object), id })
    );
    if (!result.success) return fromActionResult(result);
    return ok(result.data);
  } catch (error) {
    return handleRouteError(error);
  }
};

export const DELETE = async (request: Request, context: Context) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const { id } = await context.params;

  try {
    const result = await withUser(auth, () => deleteRecurringTransactionAction(id));
    if (!result.success) return fromActionResult(result);
    return deleted(id);
  } catch (error) {
    return handleRouteError(error);
  }
};

/**
 * POST /api/recurring-transactions/[id]/post
 *
 * Kept on the detail route as a sub-action rather than a new path, because it is
 * an operation on one recurring row. It writes a real transaction and moves a
 * balance, so it is idempotent by key like every other write.
 */
export const POST = async (request: Request, context: Context) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const { id } = await context.params;
  const idempotencyKey = request.headers.get('idempotency-key') ?? undefined;

  try {
    const result = await withUser(auth, () =>
      postRecurringTransactionNowAction(id, idempotencyKey)
    );
    if (!result.success) return fromActionResult(result);
    return ok(result.data);
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
