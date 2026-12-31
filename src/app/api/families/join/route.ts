import { authenticateRequest, withUser } from '@/lib/api/auth';
import { joinFamily } from '@/lib/api/families';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { failure, handleRouteError, ok } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';

/**
 * POST /api/families/join
 *
 * By invite code. Rate limited as a **read**, not a write: this is the one endpoint
 * where an unauthenticated guesser would be trying codes, so the tight budget
 * matters more than the direction of the operation. Sixty guesses a minute against a
 * 32-character code is not a threat; three hundred is worth watching, and this
 * shares the read budget with the caller's own browsing, which a human never
 * exhausts.
 */
export const POST = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return failure(400, ERROR_CODES.VALIDATION_ERROR, 'Request body must be valid JSON');
  }

  try {
    return ok(await withUser(auth, () => joinFamily(auth.user.id, body as never)));
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
