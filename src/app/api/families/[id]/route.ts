import { authenticateRequest, withUser } from '@/lib/api/auth';
import { readJsonBody } from '@/lib/api/body';
import { findFamily, updateFamily } from '@/lib/api/families';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { handleRouteError, ok } from '@/lib/api/respond';

type Context = { params: Promise<{ id: string }> };

/** GET /api/families/[id] — 403 when the caller is not an active member. */
export const GET = async (request: Request, context: Context) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'read');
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

  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const { id } = await context.params;

  const read = await readJsonBody(request);
  if (!read.ok) return read.response;
  const body = read.body;

  try {
    return ok(await withUser(auth, () => updateFamily(auth.user.id, id, body as never)));
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
