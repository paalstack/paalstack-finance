import { createCategoryAction } from '@/lib/actions/category-actions';
import { authenticateRequest, withUser } from '@/lib/api/auth';
import { readJsonBody } from '@/lib/api/body';
import {
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  decodeListCursor,
  paginateList,
  readCursorParams,
} from '@/lib/api/pagination';
import { categoryCursor, listCategories } from '@/lib/api/queries';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { created, failure, fromActionResult, handleRouteError, ok } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';

/**
 * GET /api/categories
 *
 * Includes the seeded system categories, which are readable by every user. A
 * client that cannot see them cannot categorise a transaction, and the mobile
 * picker would come up empty on a fresh account.
 *
 * Paginated on `sortOrder asc, name asc, id asc`. The category list is small and
 * a fresh account fits in one page, but the sort order is seeded and not unique,
 * so the cursor carries the whole tuple rather than only `sortOrder`.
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
    const rows = await listCategories(auth.user.id, {
      limit: limit + 1,
      cursor: rawCursor ? decodeListCursor(rawCursor) : null,
    });

    const page = paginateList(rows, limit, categoryCursor);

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
    const result = await withUser(auth, () => createCategoryAction(body as never));
    if (!result.success) return fromActionResult(result);
    return created(result.data, `/api/categories/${result.data.id}`);
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
