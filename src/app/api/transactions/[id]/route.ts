import {
  deleteTransactionAction,
  updateTransactionAction,
} from '@/lib/actions/transaction-actions';
import { authenticateRequest, withUser } from '@/lib/api/auth';
import { readJsonBody } from '@/lib/api/body';
import { findTransaction } from '@/lib/api/queries';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { deleted, failure, fromActionResult, handleRouteError, ok } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';

type Context = { params: Promise<{ id: string }> };

/**
 * GET /api/transactions/[id]
 *
 * Read and write both go through the caller's scope, so a row belonging to
 * somebody else is a 404 here and a rejection on PATCH. Returning 404 rather
 * than 403 is deliberate: a 403 confirms the row exists, which tells an
 * attacker their guessed id was real.
 */
export const GET = async (request: Request, context: Context) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  const { id } = await context.params;

  try {
    const row = await findTransaction(auth.user.id, id);
    if (!row) {
      return failure(404, ERROR_CODES.NOT_FOUND, 'Transaction not found');
    }
    return ok(row);
  } catch (error) {
    return handleRouteError(error);
  }
};

/**
 * PATCH /api/transactions/[id]
 *
 * The id comes from the path, never from the body, and `updateTransactionAction`
 * re-checks that the row is writable before touching a balance. A body carrying
 * a different `id` cannot redirect the update.
 */
export const PATCH = async (request: Request, context: Context) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const { id } = await context.params;

  const read = await readJsonBody(request);
  if (!read.ok) return read.response;
  const body = read.body;

  const idempotencyKey = request.headers.get('idempotency-key') ?? undefined;

  try {
    const result = await withUser(auth, () =>
      updateTransactionAction({ ...(body as object), id }, idempotencyKey)
    );

    if (!result.success) return fromActionResult(result);

    return ok(result.data);
  } catch (error) {
    return handleRouteError(error);
  }
};

/**
 * DELETE /api/transactions/[id]
 *
 * A delete reverses the balance effect, so it is idempotent by key too: a client
 * that retries after a timeout must not reverse the same balance twice.
 */
export const DELETE = async (request: Request, context: Context) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const { id } = await context.params;
  const idempotencyKey = request.headers.get('idempotency-key') ?? undefined;

  try {
    const result = await withUser(auth, () => deleteTransactionAction(id, idempotencyKey));

    if (!result.success) return fromActionResult(result);

    return deleted(id);
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
