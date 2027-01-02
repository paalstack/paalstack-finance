import { deleteCategoryAction } from '@/lib/actions/category-actions';
import { authenticateRequest, withUser } from '@/lib/api/auth';
import { findCategory } from '@/lib/api/queries';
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
    const row = await findCategory(auth.user.id, id);
    if (!row) return failure(404, ERROR_CODES.NOT_FOUND, 'Category not found');
    return ok(row);
  } catch (error) {
    return handleRouteError(error);
  }
};

/**
 * DELETE /api/categories/[id]
 *
 * No PATCH: categories are referenced by transactions, and renaming one would
 * silently relabel history. `deleteCategoryAction` owns the rule about what
 * happens to the transactions that referenced it.
 */
export const DELETE = async (request: Request, context: Context) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const { id } = await context.params;

  try {
    const result = await withUser(auth, () => deleteCategoryAction(id));
    if (!result.success) return fromActionResult(result);
    return deleted(id);
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
