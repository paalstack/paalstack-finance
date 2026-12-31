import { authenticateRequest, withUser } from '@/lib/api/auth';
import { createFamily, findFamily, findMyMembership } from '@/lib/api/families';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { created, failure, handleRouteError, ok } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';

/**
 * GET /api/families
 *
 * Returns the caller's family as a single object, or `null`, rather than an array.
 * The schema allows several memberships but the product is built around one family
 * per user, and every client screen asks "my family". An array would force each
 * client to write `families[0]` and quietly pick one when there are two.
 */
export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  try {
    const membership = await findMyMembership(auth.user.id);
    if (!membership) return ok(null);

    return ok(await findFamily(auth.user.id, membership.familyId));
  } catch (error) {
    return handleRouteError(error);
  }
};

/**
 * POST /api/families
 *
 * Creates the family and the caller's `owner` membership in one transaction. The
 * browser version makes two requests, which can leave a family with no owner if the
 * second one fails; that family is then unreachable by anyone.
 */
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
    const family = await withUser(auth, () => createFamily(auth.user.id, body as never));
    return created(family, `/api/families/${family.id}`);
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
