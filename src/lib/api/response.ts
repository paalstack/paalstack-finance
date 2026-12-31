import { NextResponse } from 'next/server';

import { toAppError } from '@/lib/utils/error';
import {
  type ActionResult,
  type ApiErrorResponse,
  type ApiSuccessResponse,
  type PaginatedApiResponse,
} from '@/types';

/** Standard 2xx JSON envelope for Route Handlers. */
export const apiSuccess = <T>(data: T, init?: ResponseInit): NextResponse<ApiSuccessResponse<T>> =>
  NextResponse.json({ success: true, data }, init);

/** 201 with the new resource and its canonical location. */
export const apiCreated = <T>(data: T, location?: string): NextResponse<ApiSuccessResponse<T>> =>
  NextResponse.json(
    { success: true, data },
    { status: 201, headers: location ? { Location: location } : undefined }
  );

/**
 * 200 with `{ id, deleted: true }`, per §5.6 of the contract.
 *
 * Not 204: the contract specifies a body, and a client that has to branch on
 * "did I get JSON or an empty response" is a client that will get it wrong.
 */
export const apiDeleted = (
  id: string
): NextResponse<ApiSuccessResponse<{ id: string; deleted: true }>> =>
  apiSuccess({ id, deleted: true as const });

/** Standard paginated JSON envelope for Route Handlers. */
export const apiPaginated = <T>(
  items: T[],
  { total, page, pageSize }: { total: number; page: number; pageSize: number }
): NextResponse<PaginatedApiResponse<T>> =>
  NextResponse.json({
    success: true,
    data: { items, total, page, pageSize, hasNextPage: page * pageSize < total },
  });

/** A specific error, when the handler knows more than the thrown error does. */
export const apiFailure = (
  status: number,
  code: string,
  message: string,
  details?: unknown
): NextResponse<ApiErrorResponse> =>
  NextResponse.json({ success: false, error: { code, message, details } }, { status });

/**
 * Converts any thrown value into a consistent error JSON envelope with the
 * correct HTTP status code. Use directly in a catch block, or via
 * `withApiErrorHandling` to avoid repeating try/catch in every handler.
 */
export const apiError = (error: unknown): NextResponse<ApiErrorResponse> => {
  const appError = toAppError(error);
  return apiFailure(appError.statusCode, appError.code, appError.message, appError.details);
};

/**
 * Converts an `ActionResult` from a Server Action into an HTTP response.
 *
 * The actions return `{ success: false, error: 'Transaction not found' }` with
 * no status code, because a Server Action has no HTTP status to give. A route
 * handler does, and a client needs to tell "not yours" from "does not exist"
 * from "your payload was wrong".
 *
 * The not-found class is matched explicitly rather than guessed from the
 * message, and only against the caller's own noun: a failure string is the
 * action's only channel, so this is the one place the layer has to read it.
 */
export const fromActionResult = <T>(
  result: ActionResult<T>,
  options: { notFound?: string; successStatus?: number } = {}
): NextResponse => {
  if (result.success) {
    return NextResponse.json(
      { success: true, data: result.data },
      { status: options.successStatus ?? 200 }
    );
  }

  // A domain rejection carries its own status and code, and those win. The
  // message-only fallback below exists for plain-string failures, but a
  // `ForbiddenError` must stay a 403: reporting it as 422 tells the client to
  // fix its payload when the payload was fine and the permission was not.
  if (result.statusCode !== undefined) {
    return apiFailure(result.statusCode, result.code ?? 'ERROR', result.error);
  }

  const isNotFound =
    options.notFound !== undefined &&
    result.error.toLowerCase().includes(options.notFound.toLowerCase());

  return apiFailure(
    isNotFound ? 404 : 422,
    isNotFound ? 'NOT_FOUND' : 'VALIDATION_ERROR',
    result.error
  );
};

/**
 * Wraps a Route Handler so any thrown `FinanceError` (or unknown error) is
 * converted into a consistent JSON error response instead of crashing the
 * request or leaking a raw 500 HTML page.
 *
 * @example
 * export const GET = withApiErrorHandling(async (request: NextRequest) => {
 *   const { user, error } = await requireAuth();
 *   if (error) throw new UnauthorizedError();
 *   return apiSuccess(await listAccounts(user.id));
 * });
 */
export const withApiErrorHandling =
  <Args extends unknown[], Res>(handler: (...args: Args) => Promise<NextResponse<Res>>) =>
  async (...args: Args): Promise<NextResponse<Res> | NextResponse<ApiErrorResponse>> => {
    try {
      return await handler(...args);
    } catch (error) {
      return apiError(error);
    }
  };
