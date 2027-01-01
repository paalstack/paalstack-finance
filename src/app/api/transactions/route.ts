import { NextResponse } from 'next/server';
import { z } from 'zod';

import { createTransactionAction } from '@/lib/actions/transaction-actions';
import { authenticateRequest, withUser } from '@/lib/api/auth';
import { decodeCursor, paginate, readCursorParams } from '@/lib/api/pagination';
import { assertReadableFamily, listTransactions, transactionCursor } from '@/lib/api/queries';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { created, failure, fromActionResult, handleRouteError, ok } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';
import { transactionFilterSchema } from '@/lib/validations/transaction';

/**
 * GET /api/transactions
 *
 * Keyset paginated, newest first. `?cursor=` continues from the last row of the
 * previous page; there is no `page`/`offset` because offset paging silently
 * skips and duplicates rows while the user is writing, which is the normal case
 * here rather than an edge case.
 *
 * Filters come from `transactionFilterSchema`, the same object the web form
 * validates against, plus `familyId` and `limit`. A second, looser parser here is
 * how an API ends up accepting a filter the UI rejects and returning a page of
 * the wrong rows.
 */

const listQuerySchema = transactionFilterSchema.omit({ page: true, pageSize: true }).extend({
  familyId: z.string().uuid('Invalid family').optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).optional(),
});

export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  const url = new URL(request.url);
  const { cursor: rawCursor, limit: rawLimit } = readCursorParams(url);

  const parsed = listQuerySchema.safeParse({
    ...Object.fromEntries(url.searchParams),
    ...(rawLimit !== null ? { limit: rawLimit } : {}),
    ...(rawCursor !== null ? { cursor: rawCursor } : {}),
  });

  if (!parsed.success) {
    return failure(
      422,
      ERROR_CODES.VALIDATION_ERROR,
      parsed.error.issues[0]?.message ?? 'Invalid query parameters',
      parsed.error.issues
    );
  }

  try {
    const filter = parsed.data;

    // Checked before it is used. An unvalidated family filter returns an empty
    // page for somebody else's family, which is indistinguishable from a family
    // with no transactions.
    if (filter.familyId) {
      await assertReadableFamily(auth.user.id, filter.familyId);
    }

    const rows = await listTransactions({
      userId: auth.user.id,
      familyId: filter.familyId ?? null,
      accountId: filter.accountId,
      categoryId: filter.categoryId,
      type: filter.type,
      status: filter.status,
      from: filter.from,
      to: filter.to,
      minAmount: filter.minAmount,
      maxAmount: filter.maxAmount,
      search: filter.search,
      tags: filter.tags,
      limit: filter.limit + 1,
      cursor: filter.cursor ? decodeCursor(filter.cursor) : null,
    });

    const page = paginate(rows, filter.limit, transactionCursor);

    return ok({
      items: page.items,
      nextCursor: page.nextCursor,
      hasNextPage: page.hasNextPage,
      limit: filter.limit,
    });
  } catch (error) {
    return handleRouteError(error);
  }
};

/**
 * POST /api/transactions
 *
 * Wraps `createTransactionAction` rather than reimplementing it, so the
 * ownership predicate, the family scope and the idempotency claim are the same
 * code the web app runs. `familyId` is accepted in the body and then resolved
 * from the account by `resolveWriteFamilyId`: if a client sends a family the
 * account does not belong to, that throws Forbidden rather than being honoured.
 *
 * `Idempotency-Key` is forwarded, which is what makes a retried mobile request
 * safe. Without it a flaky network posts the expense twice and the user's balance
 * is wrong in a way they cannot explain.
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

  const idempotencyKey = request.headers.get('idempotency-key') ?? undefined;

  try {
    const result = await withUser(auth, () =>
      createTransactionAction(body as never, idempotencyKey)
    );

    if (!result.success) return fromActionResult(result);

    return created(result.data, `/api/transactions/${result.data.id}`);
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';

/** A route that only accepts the methods it implements, with a JSON body. */
export const OPTIONS = (): NextResponse =>
  new NextResponse(null, {
    status: 204,
    headers: { Allow: 'GET, POST, OPTIONS' },
  });
