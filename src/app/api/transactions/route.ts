import { NextResponse } from 'next/server';

import { createTransactionAction } from '@/lib/actions/transaction-actions';
import { authenticateRequest, withUser } from '@/lib/api/auth';
import { listTransactions } from '@/lib/api/queries';
import { created, failure, fromActionResult, handleRouteError, ok } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';
import { transactionFilterSchema } from '@/lib/validations/transaction';

/**
 * GET /api/transactions
 *
 * Filters come from `transactionFilterSchema`, the same object the web form
 * validates against. A second, looser parser here is how an API ends up
 * accepting a filter the UI rejects and returning a page of the wrong rows.
 */
export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const url = new URL(request.url);
  const parsed = transactionFilterSchema.safeParse(Object.fromEntries(url.searchParams));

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
    const { items, total } = await listTransactions({
      userId: auth.user.id,
      accountId: filter.accountId,
      categoryId: filter.categoryId,
      type: filter.type,
      status: filter.status,
      from: filter.from,
      to: filter.to,
      minAmount: filter.minAmount,
      maxAmount: filter.maxAmount,
      search: filter.search,
      limit: filter.pageSize,
      offset: (filter.page - 1) * filter.pageSize,
    });

    return ok({
      items,
      total,
      page: filter.page,
      pageSize: filter.pageSize,
      hasNextPage: filter.page * filter.pageSize < total,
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
 * safe. Without it a flaky network posts the expense twice and the user's
 * balance is wrong in a way they cannot explain.
 */
export const POST = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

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

    if (!result.success) {
      return fromActionResult(result, { successStatus: 201 });
    }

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
