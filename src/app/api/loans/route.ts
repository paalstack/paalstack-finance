import { z } from 'zod';

import { createLoanAction } from '@/lib/actions/loan-actions';
import { authenticateRequest, withUser } from '@/lib/api/auth';
import { assertReadableFamily, listLoans } from '@/lib/api/queries';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { created, failure, fromActionResult, handleRouteError, ok } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';

/**
 * GET /api/loans
 *
 * Lists loans the caller owns or shares through a family.
 *
 * `?familyId=` narrows to one family and is checked, not just applied: an
 * unchecked filter returns an empty list for a family the caller is not in, which
 * reads as "no data" and hides a permission problem. Omitting it returns
 * everything the caller can read, matching what the web dashboard totals.
 */

const listQuerySchema = z.object({
  familyId: z.string().uuid('Invalid family').optional(),
});

export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  const url = new URL(request.url);
  const parsed = listQuerySchema.safeParse(Object.fromEntries(url.searchParams));

  if (!parsed.success) {
    return failure(
      422,
      ERROR_CODES.VALIDATION_ERROR,
      parsed.error.issues[0]?.message ?? 'Invalid query parameters',
      parsed.error.issues
    );
  }

  try {
    const { familyId } = parsed.data;
    if (familyId) await assertReadableFamily(auth.user.id, familyId);

    return ok(await listLoans(auth.user.id, familyId ?? null));
  } catch (error) {
    return handleRouteError(error);
  }
};

/**
 * POST /api/loans
 *
 * EMI amount and due date are what the reminder and burden calculations read, so
 * they are validated in the action rather than defaulted here.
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

  /**
   * No `Idempotency-Key` here, deliberately. `createLoanAction` does not take one: the
   * claim is implemented for money-moving writes (transactions, loan payments,
   * recurring posts) where a duplicate changes a balance. A retried account or
   * budget create makes a second empty record, which the user can see and delete,
   * and silently deduplicating those would be a worse trade than a stray row.
   * The header is ignored rather than rejected so one client can send it
   * uniformly across endpoints.
   */
  try {
    const result = await withUser(auth, () => createLoanAction(body as never));
    if (!result.success) return fromActionResult(result);
    return created(result.data, `/api/loans/${result.data.id}`);
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
