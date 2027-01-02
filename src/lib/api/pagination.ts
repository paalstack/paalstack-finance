import { ValidationError } from '@/lib/utils/error';

/**
 * Opaque cursor pagination for the list endpoints.
 *
 * Offset pagination (`?page=3`) has a correctness bug that shows up exactly when
 * this app is used as intended: the user is logging expenses while scrolling
 * their history. Post a transaction between page 1 and page 2 and every
 * subsequent page shifts by one, so the user sees a row twice and misses
 * another. Nothing errors, the data is just quietly wrong. Keyset pagination
 * ("everything after this row") is stable under inserts for the same reason it
 * is cheap: it seeks on an index instead of counting rows to skip.
 *
 * The cursor carries the sort key of the last row returned, not an offset. It is
 * base64url JSON rather than a signed token: it contains no secret, and a
 * hand-crafted cursor can only ask for a different valid sort position, which is
 * a query the caller is already allowed to make. It is still parsed
 * defensively — a malformed cursor is a 422, never a 500 and never a silent
 * fallback to page one, because silently restarting the list is how a client
 * duplicates every row it already had.
 *
 * Two shapes, because the lists do not share a sort key:
 *
 *   - `CursorPayload` (`{d, t, i}`) is the transaction sort,
 *     `(transactionDate, createdAt, id)`. Notifications reuse it, with `d`
 *     mirroring the timestamp, so their cursor is the same wire format.
 *   - `ListCursor` (`{s, i}`) carries the values of whatever key that endpoint
 *     sorts on, in the order its `toCursor` produces them. Accounts sort by
 *     default-then-name, categories by sort order then name, and a `{d, t, i}`
 *     cursor cannot express either.
 *
 * `id` is the tiebreaker in both, and it is not decoration: without it two rows
 * sharing a date and a timestamp make the cursor ambiguous and one of them is
 * skipped.
 */

export type CursorPayload = {
  /** ISO date of the last row (`YYYY-MM-DD`). */
  d: string;
  /** ISO timestamp of the last row. */
  t: string;
  /** Row id of the last row. */
  i: string;
};

/**
 * A cursor for a list whose sort key is not a transaction date.
 *
 * `s` holds that endpoint's own sort values, in the order the endpoint defines.
 * The values and the direction of each key live together in `queries.ts`, next to
 * the `ORDER BY` they have to agree with, because a cursor built from a different
 * key than the query sorts on silently skips or repeats rows.
 *
 * `null` is not produced by any endpoint that uses this today: every key chosen
 * is a `NOT NULL` column, which keeps the predicate free of `IS NULL` branches.
 * The type allows it so a future nullable key does not need a new cursor shape.
 */
export type ListCursor = {
  s: (string | number | boolean | null)[];
  i: string;
};

/**
 * Ceiling on a page of any list.
 *
 * The bounded lists (accounts, budgets, categories, loans, recurring) used to
 * return every row. That is fine for one household and wrong for the client that
 * has to render it, so they now take the same `limit`/`cursor` pair the
 * transaction list does. The default is deliberately high — these lists are tens
 * of rows, and a client that never passes `limit` should still get everything it
 * used to, not a truncated first page it cannot tell is truncated.
 */
export const MAX_LIST_LIMIT = 500;

/** Rows per page when the caller does not ask. Matches the previous behaviour. */
export const DEFAULT_LIST_LIMIT = 100;

const isCursorPayload = (value: unknown): value is CursorPayload => {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.d === 'string' &&
    typeof candidate.t === 'string' &&
    typeof candidate.i === 'string' &&
    candidate.d.length > 0 &&
    candidate.t.length > 0 &&
    candidate.i.length > 0
  );
};

const isListCursor = (value: unknown): value is ListCursor => {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (!Array.isArray(candidate.s) || typeof candidate.i !== 'string') return false;
  if (candidate.i.length === 0) return false;
  return candidate.s.every(
    (item) =>
      item === null ||
      typeof item === 'string' ||
      typeof item === 'number' ||
      typeof item === 'boolean'
  );
};

export const encodeCursor = (payload: CursorPayload): string =>
  Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');

export const encodeListCursor = (payload: ListCursor): string =>
  Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');

/**
 * Decodes a cursor, throwing `ValidationError` on anything malformed.
 *
 * Deliberately strict. A cursor is produced by this API, so a bad one means the
 * client built it by hand or truncated it; either way the honest answer is 422
 * with a message the client can act on, not a 500 or an empty page.
 *
 * The two decoders are mutually exclusive on purpose. A `ListCursor` fed to
 * `decodeCursor` fails for want of `d`/`t`/`i`, and the reverse fails for want of
 * `s`. A client that pages an accounts list with a transactions cursor therefore
 * gets a 422 that names the problem, instead of an empty second page it would
 * read as "no more accounts".
 */
export const decodeCursor = (cursor: string): CursorPayload => {
  let parsed: unknown;

  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new ValidationError('Invalid cursor: not a cursor this API produced');
  }

  if (!isCursorPayload(parsed)) {
    throw new ValidationError('Invalid cursor: missing sort key fields');
  }

  return parsed;
};

export const decodeListCursor = (cursor: string): ListCursor => {
  let parsed: unknown;

  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new ValidationError('Invalid cursor: not a cursor this API produced');
  }

  if (!isListCursor(parsed)) {
    throw new ValidationError('Invalid cursor: missing sort key fields');
  }

  return parsed;
};

/**
 * The `nextCursor` for a page, or `null` when there is nothing after it.
 *
 * Derived from the row count rather than a separate `COUNT(*)`, which is the
 * other half of why keyset paging is cheap: one query per page, no total. The
 * caller fetches `limit + 1` rows, this trims the extra one and reports whether
 * it existed.
 *
 * A `null` next cursor means "you have the end", and it is the only signal a
 * client needs. `hasNextPage` is included as well because it is what the
 * existing envelope already promised and what a UI binds to.
 */
export const paginate = <T>(
  rows: T[],
  limit: number,
  toCursor: (row: T) => CursorPayload
): { items: T[]; nextCursor: string | null; hasNextPage: boolean } => {
  const hasNextPage = rows.length > limit;
  const items = hasNextPage ? rows.slice(0, limit) : rows;
  const last = items.at(-1);

  return {
    items,
    nextCursor: hasNextPage && last ? encodeCursor(toCursor(last)) : null,
    hasNextPage,
  };
};

/** `paginate` for a list that sorts on its own key rather than a transaction date. */
export const paginateList = <T>(
  rows: T[],
  limit: number,
  toCursor: (row: T) => ListCursor
): { items: T[]; nextCursor: string | null; hasNextPage: boolean } => {
  const hasNextPage = rows.length > limit;
  const items = hasNextPage ? rows.slice(0, limit) : rows;
  const last = items.at(-1);

  return {
    items,
    nextCursor: hasNextPage && last ? encodeListCursor(toCursor(last)) : null,
    hasNextPage,
  };
};

/**
 * Reads `?cursor=` and `?limit=` from a request.
 *
 * `limit` is capped rather than clamped: a client asking for 5000 rows is asking
 * for a query that scans the table, and quietly returning 100 would hide the
 * mistake. The cap is enforced by the schema in the route, so this only parses.
 */
export const readCursorParams = (url: URL): { cursor: string | null; limit: number | null } => {
  const cursor = url.searchParams.get('cursor');
  const rawLimit = url.searchParams.get('limit');
  const limit = rawLimit === null ? null : Number(rawLimit);

  return {
    cursor: cursor && cursor.length > 0 ? cursor : null,
    limit: limit !== null && Number.isFinite(limit) ? limit : null,
  };
};
