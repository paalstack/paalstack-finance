import { AsyncLocalStorage } from 'node:async_hooks';

import { type User } from '@supabase/supabase-js';

import { createClient, createClientWithToken } from '@/lib/supabase/server';
import { UnauthorizedError } from '@/lib/utils/error';

/**
 * Carries the authenticated user for the current request.
 *
 * The REST layer wraps the existing Server Actions rather than reimplementing
 * their ownership, family-scope and idempotency logic. That was the explicit
 * design decision: a second copy of those rules is how the cross-tenant write
 * bug got in the first time, and the copy would drift the moment either side
 * changed.
 *
 * The obstacle is that the actions call `assertAuthWrite()`, which calls
 * `requireAuth()`, which reads cookies. A mobile client sends a bearer token
 * and no cookies, so the action would see no user.
 *
 * Rewriting nine action files to take a user parameter would work, but it means
 * touching every write path to add a mechanism none of them need, and a
 * mis-typed call site would compile fine while quietly skipping the check.
 * Instead, the request scope is set once by the route handler and read by
 * `requireAuth`. The actions stay exactly as they are, and the only code that
 * knows about bearer tokens is the three files that need to.
 *
 * AsyncLocalStorage rather than a module-level variable: a variable would be
 * shared by every in-flight request on the same instance, so two concurrent
 * callers would see each other's user. That is the bug this whole layer exists
 * to prevent.
 */

/**
 * How the caller proved who they are.
 *
 * This discriminator exists because "there is a scope" and "there is a Supabase
 * access token" are different facts, and conflating them is how an MCP request
 * ends up authenticated as whatever browser session was lying around.
 *
 *   - `supabase` — a real Supabase access token, from a cookie or a bearer
 *     header. A Supabase client can be built from it and will query as this
 *     user.
 *   - `mcp-token` — our own long-lived token, verified by hashing it against
 *     `mcp_tokens`. It is **not** a Supabase token. There is no session behind
 *     it, so a Supabase client cannot represent this caller and must never be
 *     built for one.
 */
export type RequestScopeVerifier = 'supabase' | 'mcp-token';

export type RequestScope = {
  /** The verified user for this request. */
  user: User;
  /**
   * The Supabase access token, when there is one.
   *
   * `null` for an `mcp-token` scope. It was `string` before MCP existed, and
   * that type was load-bearing: it forced every scope to carry a token, which
   * is why the first attempt at MCP auth passed `undefined` into a template
   * literal and sent `Bearer undefined` to Supabase instead of failing.
   */
  accessToken: string | null;
  /** How `user` was proven. Governs whether a Supabase client may be built. */
  verifiedBy: RequestScopeVerifier;
  /**
   * Permission scopes the credential carries. Only meaningful for `mcp-token`;
   * a Supabase session is not scope-limited.
   */
  scopes: string[];
};

const storage = new AsyncLocalStorage<RequestScope>();

/** Runs `fn` with the given user visible to every nested auth call. */
export const runWithRequestScope = async <T>(
  scope: RequestScope,
  fn: () => Promise<T>
): Promise<T> => storage.run(scope, fn);

/** The scope for the current request, or undefined on a cookie-authenticated one. */
export const currentRequestScope = (): RequestScope | undefined => storage.getStore();

/** True when the caller is authenticated by an MCP token rather than a Supabase session. */
export const isMcpTokenScope = (): boolean => currentRequestScope()?.verifiedBy === 'mcp-token';

/**
 * A Supabase client for the current request.
 *
 * Falls back to the cookie client when there is no scope, so the same helper is
 * safe in Server Components and in route handlers for either auth mechanism.
 *
 * Throws for an `mcp-token` scope instead of falling back. This is the fix for
 * the defect the MCP review found: the old version passed `scope.accessToken`
 * straight into `createClientWithToken`, so an MCP caller with no Supabase token
 * produced `Authorization: Bearer undefined`. Supabase answered that as an
 * anonymous request rather than an error, which meant a query intended for the
 * token's user could have been served as nobody, or, worse, as whatever the
 * cookie jar held on a request that also carried cookies.
 *
 * Reaching this under an MCP scope means some code path needs a Supabase
 * session that an MCP caller cannot have. That is a programming error, and it
 * should be loud rather than quietly degraded.
 *
 * A `supabase` scope with no token is not an error: that is a cookie-
 * authenticated caller, and the cookie client is exactly right for it. Only the
 * `mcp-token` discriminator means "there is no session here at all". Gating on
 * the token's absence instead would break every cookie request, which is what
 * the first version of this guard did.
 */
export const currentSupabaseClient = async () => {
  const scope = currentRequestScope();

  if (!scope) return createClient();

  if (scope.verifiedBy === 'mcp-token') {
    throw new UnauthorizedError(
      'This request was authenticated with an MCP token, which has no Supabase session. ' +
        'Use the Drizzle-backed helpers in this case rather than a Supabase client.'
    );
  }

  return scope.accessToken ? createClientWithToken(scope.accessToken) : createClient();
};
