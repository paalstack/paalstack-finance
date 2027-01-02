import { createRecurringTransactionAction } from '@/lib/actions/recurring-transaction-actions';
import { authenticateRequest, withUser } from '@/lib/api/auth';
import { readJsonBody } from '@/lib/api/body';
import {
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  decodeListCursor,
  paginateList,
  readCursorParams,
} from '@/lib/api/pagination';
import { listRecurringTransactions, recurringCursor } from '@/lib/api/queries';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { created, failure, fromActionResult, handleRouteError, ok } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';

/**
 * GET /api/recurring-transactions
 *
 * Keyset paginated on `nextRunDate asc, id asc` — what is due next, which is the
 * order the screen shows and the order a person thinks in.
 */
export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  const url = new URL(request.url);
  const { cursor: rawCursor, limit: rawLimit } = readCursorParams(url);
  const limit = rawLimit ?? DEFAULT_LIST_LIMIT;

  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    return failure(
      422,
      ERROR_CODES.VALIDATION_ERROR,
      `limit must be an integer between 1 and ${MAX_LIST_LIMIT}`
    );
  }

  try {
    const rows = await listRecurringTransactions(auth.user.id, {
      limit: limit + 1,
      cursor: rawCursor ? decodeListCursor(rawCursor) : null,
    });

    const page = paginateList(rows, limit, recurringCursor);

    return ok({
      items: page.items,
      nextCursor: page.nextCursor,
      hasNextPage: page.hasNextPage,
      limit,
    });
  } catch (error) {
    return handleRouteError(error);
  }
};

export const POST = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const read = await readJsonBody(request);
  if (!read.ok) return read.response;
  const body = read.body;

  try {
    const result = await withUser(auth, () => createRecurringTransactionAction(body as never));
    if (!result.success) return fromActionResult(result);
    return created(result.data, `/api/recurring-transactions/${result.data.id}`);
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
