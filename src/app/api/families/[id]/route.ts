import { authenticateRequest, withUser } from '@/lib/api/auth';
import { findFamily, updateFamily } from '@/lib/api/families';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { failure, handleRouteError, ok } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';

type Context = { params: Promise<{ id: string }> };

/** GET /api/families/[id] — 403 when the caller is not an active member. */
export const GET = async (request: Request, context: Context) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  const { id } = await context.params;

  try {
    return ok(await findFamily(auth.user.id, id));
  } catch (error) {
    return handleRouteError(error);
  }
};

/**
 * PATCH /api/families/[id]
 *
 * Requires role ≥ `admin`, checked inside `updateFamily` so the rule cannot be
 * skipped by a caller that forgets to pass a flag.
 */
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
    return ok(await withUser(auth, () => updateFamily(auth.user.id, id, body as never)));
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
