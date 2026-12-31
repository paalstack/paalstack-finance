import { authenticateRequest, withUser } from '@/lib/api/auth';
import { removeMember, updateMemberRole } from '@/lib/api/families';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { failure, handleRouteError, ok } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';

type Context = { params: Promise<{ id: string; memberId: string }> };

/**
 * PATCH /api/families/[id]/members/[memberId]
 *
 * Role change. `owner` is not assignable and the owner's own role cannot be
 * changed — both enforced in `updateMemberRole`, because a silent second owner or a
 * locked-out owner are failures that cannot be undone through the API.
 */
export const PATCH = async (request: Request, context: Context) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const { id, memberId } = await context.params;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return failure(400, ERROR_CODES.VALIDATION_ERROR, 'Request body must be valid JSON');
  }

  try {
    return ok(
      await withUser(auth, () =>
        updateMemberRole(auth.user.id, id, { ...(body as object), memberId } as never)
      )
    );
  } catch (error) {
    return handleRouteError(error);
  }
};

/**
 * DELETE /api/families/[id]/members/[memberId]
 *
 * Soft removal (`status: 'removed'`). A member may remove themselves; removing
 * another person needs role ≥ `admin`; the owner cannot be removed.
 */
export const DELETE = async (request: Request, context: Context) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const { id, memberId } = await context.params;

  try {
    return ok(await withUser(auth, () => removeMember(auth.user.id, id, memberId)));
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
