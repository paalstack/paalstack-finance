import { archiveAccountAction, updateAccountAction } from '@/lib/actions/account-actions';
import { authenticateRequest, withUser } from '@/lib/api/auth';
import { readJsonBody } from '@/lib/api/body';
import { findAccount } from '@/lib/api/queries';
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
    const row = await findAccount(auth.user.id, id);
    if (!row) return failure(404, ERROR_CODES.NOT_FOUND, 'Account not found');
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
    const result = await withUser(auth, () => updateAccountAction({ ...(body as object), id }));
    if (!result.success) return fromActionResult(result);
    return ok(result.data);
  } catch (error) {
    return handleRouteError(error);
  }
};

/**
 * DELETE /api/accounts/[id] — archives, does not destroy.
 *
 * Hard-deleting an account would orphan its transactions or cascade them away,
 * which silently changes the user's history. `archiveAccountAction` keeps the
 * rows and hides the account, so the ledger stays true.
 */
export const DELETE = async (request: Request, context: Context) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const { id } = await context.params;

  try {
    const result = await withUser(auth, () => archiveAccountAction(id));
    if (!result.success) return fromActionResult(result);
    return deleted(id);
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
