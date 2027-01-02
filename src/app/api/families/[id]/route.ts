import { authenticateRequest, withUser } from '@/lib/api/auth';
import { readJsonBody } from '@/lib/api/body';
import { deleteFamily, findFamily, updateFamily } from '@/lib/api/families';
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

/**
 * DELETE /api/families/[id]
 *
 * Owner only. Destroys the family and every membership row, invite and activity
 * entry hanging off it. Financial history is **not** destroyed: accounts,
 * transactions, budgets, loans, notifications, subscriptions and AI conversations
 * all detach (`family_id` becomes null) and revert to being personal.
 *
 * `deleteFamily` carries the reasoning. This handler only decides who may call it,
 * which is `deleteFamily`'s job too - it re-checks the role rather than trusting
 * the route, so a second caller cannot forget to.
 */
export const DELETE = async (request: Request, context: Context) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  /**
   * `write`, not a lighter bucket. This is the single most destructive call in the
   * API, so it shares the write ceiling rather than getting a looser one.
   */
  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const { id } = await context.params;

  try {
    return ok(await deleteFamily(auth.user.id, id));
  } catch (error) {
    return handleRouteError(error);
  }
};
