import { buildUserExport } from '@/lib/account/export';
import { authenticateRequest } from '@/lib/api/auth';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { failure, handleRouteError } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';

/**
 * GET /api/account/export
 *
 * Everything this app holds about the caller, as a JSON download.
 *
 * A download rather than a JSON body: the response sets `Content-Disposition` so the
 * browser saves a file, because a portability copy that lands in a tab and gets closed
 * is not a copy. The filename carries the date so two exports are distinguishable.
 *
 * Rate-limited on the read bucket and bounded by the export module's row caps, since a
 * decade of transactions is a real amount of work to assemble. It is a GET rather than
 * a POST because it reads and changes nothing, and a POST would make it look like it
 * could be triggered from another origin with a form.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  try {
    const file = await buildUserExport(auth.user.id);

    if (!file) {
      return failure(404, ERROR_CODES.NOT_FOUND, 'No account to export.');
    }

    const stamp = file.generatedAt.slice(0, 10);

    return new Response(JSON.stringify(file, null, 2), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="paalmoney-export-${stamp}.json"`,
        /**
         * The file is the user's own data and must not sit in a shared cache. `private`
         * and `no-store` together, because either one alone is ignored by some proxies.
         */
        'cache-control': 'private, no-store',
      },
    });
  } catch (error) {
    return handleRouteError(error);
  }
};
