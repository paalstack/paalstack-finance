import { authenticateRequest } from '@/lib/api/auth';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { failure, handleRouteError, ok } from '@/lib/api/respond';
import {
  DEFAULT_AUDIT_PAGE,
  MAX_AUDIT_PAGE,
  countAuditEntries,
  listAuditEntries,
} from '@/lib/mcp/audit';
import { ERROR_CODES } from '@/lib/utils/error';

/**
 * GET /api/mcp-audit — what MCP clients did with this user's tokens.
 *
 * Authenticated by a Supabase session, **not** by a `pfm_` token. A token that
 * could read its own trail would let a compromised credential learn what the
 * user has already noticed and time its next write around that. Reading the
 * record is the owner's act, so it takes the owner's session.
 *
 * Query parameters, all optional:
 *
 *   `limit`   1..100, default 25
 *   `before`  ISO timestamp cursor; rows strictly older than it
 *   `mutating` `true` to show only writes
 *
 * The cursor is a timestamp rather than an offset because rows are appended
 * continuously: paging by offset while a client is writing repeats and skips
 * entries, which on an audit trail reads as missing evidence.
 */
export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  const params = new URL(request.url).searchParams;

  const rawLimit = params.get('limit');
  const parsedLimit = rawLimit === null ? DEFAULT_AUDIT_PAGE : Number(rawLimit);
  if (!Number.isFinite(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_AUDIT_PAGE) {
    return failure(
      422,
      ERROR_CODES.VALIDATION_ERROR,
      `limit must be a number between 1 and ${MAX_AUDIT_PAGE}`
    );
  }

  const rawBefore = params.get('before');
  let before: Date | undefined;
  if (rawBefore !== null) {
    const parsed = new Date(rawBefore);
    if (Number.isNaN(parsed.getTime())) {
      return failure(422, ERROR_CODES.VALIDATION_ERROR, 'before must be an ISO timestamp');
    }
    before = parsed;
  }

  try {
    const [entries, total] = await Promise.all([
      listAuditEntries({
        userId: auth.user.id,
        limit: parsedLimit,
        before,
        mutatingOnly: params.get('mutating') === 'true',
      }),
      countAuditEntries(auth.user.id),
    ]);

    /**
     * `nextBefore` is derived from the last row returned, not from a count.
     *
     * A page shorter than `limit` means the end, so it is null: a client that
     * keeps requesting an empty cursor would otherwise poll forever.
     */
    const nextBefore =
      entries.length === parsedLimit ? (entries.at(-1)?.createdAt.toISOString() ?? null) : null;

    return ok({ entries, total, nextBefore });
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
