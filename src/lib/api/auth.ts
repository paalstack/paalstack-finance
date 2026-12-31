import { type User } from '@supabase/supabase-js';
import { type NextResponse } from 'next/server';

import { type RequestScope, runWithRequestScope } from '@/lib/auth/request-scope';
import { createClientWithToken } from '@/lib/supabase/server';
import { ERROR_CODES, UnauthorizedError } from '@/lib/utils/error';

import { failure } from './respond';

/**
 * Authenticates a REST request and runs the handler inside a request scope.
 *
 * Two mechanisms, one entry point:
 *
 *   - `Authorization: Bearer <access token>` — mobile and MCP. Verified with
 *     `supabase.auth.getUser(token)`, which is a real network call to the auth
 *     server. Decoding the JWT locally and trusting `sub` would let anybody
 *     forge a user id, so that is not what happens here.
 *   - session cookie — the web app, if it ever calls its own API.
 *
 * When a bearer token is present it wins, and a bad one is a hard 401 rather
 * than a silent fall-through to cookies. Falling through would mean an expired
 * token quietly authenticated the request as whoever the cookie jar held, which
 * on a shared machine is the wrong user.
 */
export type RouteAuth = {
  user: User;
  accessToken: string | null;
};

export const authenticateRequest = async (
  request: Request
): Promise<{ auth: RouteAuth; response: null } | { auth: null; response: NextResponse }> => {
  const header = request.headers.get('authorization');
  const bearer = header?.toLowerCase().startsWith('bearer ')
    ? header.slice('bearer '.length).trim()
    : null;

  if (bearer) {
    const supabase = createClientWithToken(bearer);
    const {
      data: { user },
      error,
    } = await supabase.auth.getUser(bearer);

    if (error || !user) {
      return {
        auth: null,
        response: failure(
          401,
          ERROR_CODES.UNAUTHORIZED,
          'Invalid or expired access token. Sign in again to get a new one.'
        ),
      };
    }

    return { auth: { user, accessToken: bearer }, response: null };
  }

  // No bearer token: try the cookie session the web app already uses.
  const { createClient } = await import('@/lib/supabase/server');

  let user: User | null = null;
  try {
    const supabase = await createClient();
    const {
      data: { user: cookieUser },
    } = await supabase.auth.getUser();
    user = cookieUser;
  } catch {
    /**
     * `cookies()` throws outside a Next request scope. That should not happen in
     * a route handler, but if it ever does the honest answer is 401, not a 500:
     * the caller is not authenticated, and a stack trace in the response tells
     * them nothing they can act on.
     */
    user = null;
  }

  if (!user) {
    return {
      auth: null,
      response: failure(
        401,
        ERROR_CODES.UNAUTHORIZED,
        'Authentication required. Send an Authorization: Bearer <access token> header.'
      ),
    };
  }

  return { auth: { user, accessToken: null }, response: null };
};

/**
 * Runs `fn` as the authenticated user.
 *
 * The scope is what makes the existing Server Actions work unchanged: they call
 * `assertAuthWrite()`, which calls `requireAuth()`, which now reads this scope
 * instead of reaching for cookies.
 *
 * The scope is established **whenever the caller is authenticated**, not only
 * when there is an access token. The previous version gated on
 * `auth.accessToken`, so a caller authenticated some other way ran with no
 * scope at all, and `requireAuth()` fell through to the cookie path. On a
 * request that also carried a session cookie, that meant acting as the cookie's
 * user. Nothing threw; it just used the wrong identity, which is the worst
 * shape a bug can take.
 *
 * `verifiedBy` now says how the user was proven, so downstream code can decide
 * whether a Supabase client is even meaningful for this caller.
 */
export const withUser = async <T>(
  auth: RouteAuth,
  fn: () => Promise<T>,
  options: { verifiedBy?: RequestScope['verifiedBy']; scopes?: string[] } = {}
): Promise<T> => {
  const scope: RequestScope = {
    user: auth.user,
    accessToken: auth.accessToken,
    verifiedBy: options.verifiedBy ?? 'supabase',
    scopes: options.scopes ?? [],
  };

  return runWithRequestScope(scope, fn);
};

/** Throws rather than returning, for use inside a scope where a 401 is a bug. */
export const assertUser = (auth: RouteAuth | null): RouteAuth => {
  if (!auth) throw new UnauthorizedError();
  return auth;
};
