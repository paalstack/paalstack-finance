import { createAccountAction } from '@/lib/actions/account-actions';
import { authenticateRequest, withUser } from '@/lib/api/auth';
import { listAccounts } from '@/lib/api/queries';
import { created, failure, fromActionResult, handleRouteError, ok } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';

/** GET /api/accounts — accounts the caller owns or shares through a family. */
export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  try {
    return ok(await listAccounts(auth.user.id));
  } catch (error) {
    return handleRouteError(error);
  }
};

/**
 * POST /api/accounts
 *
 * The opening balance is set here, which is why `createAccountAction` is the
 * only path: an account's balance is not a derived figure, it starts somewhere
 * and moves with transactions.
 */
export const POST = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return failure(400, ERROR_CODES.VALIDATION_ERROR, 'Request body must be valid JSON');
  }

  try {
    const result = await withUser(auth, () => createAccountAction(body as never));
    if (!result.success) return fromActionResult(result);
    return created(result.data, `/api/accounts/${result.data.id}`);
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
