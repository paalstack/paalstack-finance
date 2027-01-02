import { authenticateRequest, withUser } from '@/lib/api/auth';
import { readJsonBody } from '@/lib/api/body';
import { joinFamily } from '@/lib/api/families';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { handleRouteError, ok } from '@/lib/api/respond';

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

  const limited = await enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  const read = await readJsonBody(request);
  if (!read.ok) return read.response;
  const body = read.body;

  try {
    return ok(await withUser(auth, () => joinFamily(auth.user.id, body as never)));
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
