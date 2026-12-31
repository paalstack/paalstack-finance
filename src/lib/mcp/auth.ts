import { type AuthInfo } from '@modelcontextprotocol/server';

import { type RouteAuth } from '@/lib/api/auth';
import { failure } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';
import { logger } from '@/lib/utils/logger';

import { touchLastUsed, verifyToken, type McpPrincipal, type TokenRejection } from './tokens';

/**
 * Turns a bearer header into a verified caller, or a 401.
 *
 * The SDK does no authentication of its own. It passes `authInfo` through to the
 * factory and never looks at the `Authorization` header, which the spike proved
 * by sending a forged JWT and watching `authInfo` stay unchanged. So this function
 * is the entire gate, and it runs *before* `handler.fetch` is called. A request
 * that reaches the SDK without passing through here is unauthenticated.
 *
 * Every rejection answers the same body. A caller learns that the credential did
 * not work, not whether it was malformed, unknown, revoked or expired: telling
 * them apart tells an attacker which half they got right, and the useful
 * distinction for the legitimate user ("mint a new one") is the same either way.
 */

export type McpAuthOutcome =
  | { ok: true; principal: McpPrincipal; auth: RouteAuth; authInfo: AuthInfo }
  | { ok: false; response: Response; reason: TokenRejection | 'missing' };

/** Extracts the bearer value, or `null` when the header is absent or not a bearer. */
export const readBearer = (request: Request): string | null => {
  const header = request.headers.get('authorization');
  if (!header) return null;
  if (!header.toLowerCase().startsWith('bearer ')) return null;

  const value = header.slice('bearer '.length).trim();
  return value.length > 0 ? value : null;
};

/**
 * The 401 every rejection produces.
 *
 * `WWW-Authenticate` names the scheme so a client knows what to send. The message
 * is written for a developer wiring a connector: it says what to do, because an
 * agent cannot ask a question and will retry on anything ambiguous.
 */
const unauthorized = (): Response =>
  new Response(
    JSON.stringify({
      success: false,
      error: {
        code: ERROR_CODES.UNAUTHORIZED,
        message:
          'Invalid or missing MCP token. Mint one in settings and send it as "Authorization: Bearer pfm_...".',
      },
    }),
    {
      status: 401,
      headers: {
        'content-type': 'application/json',
        'www-authenticate': 'Bearer realm="paalstack-finance"',
      },
    }
  );

/**
 * Verifies the request's bearer token and builds the identity the MCP layer runs as.
 *
 * `verifiedBy: 'mcp-token'` is the load-bearing part. It is what tells
 * `requireAuth` and `currentSupabaseClient` that this caller has no Supabase
 * session, so a code path needing one fails loudly instead of quietly borrowing a
 * cookie. Without it, a request that also carried a browser cookie would act as
 * the cookie's user.
 */
export const authenticateMcpRequest = async (request: Request): Promise<McpAuthOutcome> => {
  const token = readBearer(request);

  if (!token) {
    return { ok: false, response: unauthorized(), reason: 'missing' };
  }

  const result = await verifyToken(token);

  if (!result.ok) {
    // Logged with the reason, because that is the only place the distinction
    // exists. The response deliberately does not carry it.
    logger.warn(`[mcp] token rejected: ${result.reason}`);
    return { ok: false, response: unauthorized(), reason: result.reason };
  }

  const { principal } = result;

  // Fire-and-forget: a failed timestamp write must not fail a tool call that is
  // otherwise fine. `touchLastUsed` swallows its own errors for the same reason.
  void touchLastUsed(principal.tokenId);

  return {
    ok: true,
    principal,
    auth: { user: { id: principal.userId } as RouteAuth['user'], accessToken: null },
    authInfo: {
      // The SDK requires a token and a clientId. The token is deliberately not
      // the real credential: `authInfo` is handed to the factory and can end up
      // in a log or an error, so it carries an identifier, not a secret.
      token: principal.tokenId,
      clientId: principal.userId,
      scopes: principal.scopes,
      extra: { userId: principal.userId, tokenId: principal.tokenId },
    },
  };
};

/** The 401 used when a route refuses to serve at all. Exported for tests. */
export const unauthorizedResponse = unauthorized;

/** Re-exported so a route does not need to know which module owns the failure shape. */
export { failure };
