import { authenticateRequest } from '@/lib/api/auth';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { failure, handleRouteError, ok } from '@/lib/api/respond';
import { revokeToken } from '@/lib/mcp/tokens';
import { ERROR_CODES } from '@/lib/utils/error';

type Context = { params: Promise<{ id: string }> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * DELETE /api/mcp-tokens/[id] — revoke one token.
 *
 * Soft revoke: the row stays with `revoked_at` set, so "I revoked this on the 3rd"
 * is answerable later and the hash keeps occupying its unique slot, which means a
 * revoked token cannot be silently re-minted to the same value.
 *
 * The 200 carries `{ id, revoked: true }` rather than the contract's usual
 * `{ id, deleted: true }`, because nothing was deleted. Saying `deleted` would
 * invite a client to stop listing a row that is still there.
 *
 * A malformed id is a 422 before any query: `revokeToken` runs a UUID comparison,
 * and Postgres would raise a type error for a non-uuid string, which surfaces as a
 * 500 for what is plainly a bad request.
 *
 * Scoping is by `userId` inside the same UPDATE, so revoking somebody else's token
 * matches nothing and answers 404, indistinguishable from an id that does not
 * exist. That is deliberate: a 403 would confirm the id is real.
 */
export const DELETE = async (request: Request, context: Context) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const { id } = await context.params;

  if (!UUID.test(id)) {
    return failure(422, ERROR_CODES.VALIDATION_ERROR, 'Invalid token id');
  }

  try {
    const revoked = await revokeToken(auth.user.id, id);
    return ok({ id: revoked.id, revoked: true as const });
  } catch (error) {
    return handleRouteError(error);
  }
};

/**
 * GET /api/mcp-tokens/[id] is deliberately absent.
 *
 * A single-token read would return the same summary the collection already
 * returns, and every extra endpoint that touches a credential table is another
 * place for the scoping predicate to be written wrong. The list is enough.
 */
export const dynamic = 'force-dynamic';
