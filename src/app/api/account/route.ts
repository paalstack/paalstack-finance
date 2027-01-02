import { z } from 'zod';

import { deleteUserAccount } from '@/lib/account/delete';
import { authenticateRequest } from '@/lib/api/auth';
import { readJsonBody } from '@/lib/api/body';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { failure, handleRouteError, ok } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';
import { logger } from '@/lib/utils/logger';

/**
 * DELETE /api/account
 *
 * Closes the account, permanently.
 *
 * There is no soft delete and no grace period, so three gates stand in front of it:
 *
 *   1. **A session.** It has to be the account's own session, not a bearer token from
 *      an MCP client. A read token that was minted to answer questions must not be able
 *      to destroy the ledger, and an MCP tool call is exactly the shape of request that
 *      could be prompted into doing it. Bearer callers are refused by name so the
 *      error explains itself.
 *   2. **A typed confirmation.** `confirm` has to equal the user's own email. A
 *      destructive action this large must not be reachable by a stray `fetch` with an
 *      empty body, and an email is the one string a user cannot produce by accident.
 *   3. **A write rate limit.** A delete that retries in a loop is a delete that
 *      hammers the auth admin API.
 *
 * The refusals that come back from `deleteUserAccount` are 409 rather than 400: the
 * request is well-formed and the caller is allowed, but the account's own state
 * (a live subscription, a shared family) has to change first.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const bodySchema = z.object({
  confirm: z.string().min(1, 'Type your email address to confirm.'),
  handOverOwnedFamiliesTo: z.string().uuid().nullable().optional(),
});

export const DELETE = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  /**
   * A cookie session is required. `accessToken` is set when the caller authenticated
   * with a bearer token, and a token that exists to let a chat client read a balance
   * must not be able to delete the account it reads.
   */
  if (auth.accessToken) {
    return failure(
      403,
      ERROR_CODES.FORBIDDEN,
      'Account deletion has to be done from the web app while signed in, not with an API token.'
    );
  }

  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const read = await readJsonBody(request);
  if (!read.ok) return read.response;

  const parsed = bodySchema.safeParse(read.body);
  if (!parsed.success) {
    return failure(
      422,
      ERROR_CODES.VALIDATION_ERROR,
      parsed.error.issues[0]?.message ?? 'Invalid input'
    );
  }

  const email = auth.user.email?.trim().toLowerCase();
  const confirm = parsed.data.confirm.trim().toLowerCase();

  if (!email || confirm !== email) {
    return failure(
      422,
      ERROR_CODES.VALIDATION_ERROR,
      'Type the email address on this account to confirm. Nothing was deleted.'
    );
  }

  try {
    const result = await deleteUserAccount(auth.user.id, {
      handOverOwnedFamiliesTo: parsed.data.handOverOwnedFamiliesTo ?? null,
    });

    if (!result.deleted) {
      logger.warn('Refused an account deletion', {
        userId: auth.user.id,
        code: result.refusal.code,
      });

      return failure(
        result.refusal.code === 'NOT_FOUND' ? 404 : 409,
        result.refusal.code,
        result.refusal.message,
        result.refusal.blockedFamilies
      );
    }

    return ok({
      deleted: true,
      cancelledSubscription: result.cancelledSubscription,
      familiesLeft: result.familiesLeft,
    });
  } catch (error) {
    return handleRouteError(error);
  }
};
