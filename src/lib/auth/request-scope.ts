import { AsyncLocalStorage } from 'node:async_hooks';

import { type User } from '@supabase/supabase-js';

import { createClient, createClientWithToken } from '@/lib/supabase/server';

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

export type RequestScope = {
  /** The verified user for this request. */
  user: User;
  /** The access token, reused so role checks query as the same user. */
  accessToken: string;
};

const storage = new AsyncLocalStorage<RequestScope>();

/** Runs `fn` with the given user visible to every nested auth call. */
export const runWithRequestScope = async <T>(
  scope: RequestScope,
  fn: () => Promise<T>
): Promise<T> => storage.run(scope, fn);

/** The scope for the current request, or undefined on a cookie-authenticated one. */
export const currentRequestScope = (): RequestScope | undefined => storage.getStore();

/**
 * A Supabase client for the current request.
 *
 * Falls back to the cookie client when there is no scope, so the same helper is
 * safe in Server Components and in route handlers for either auth mechanism.
 */
export const currentSupabaseClient = async () => {
  const scope = currentRequestScope();
  return scope ? createClientWithToken(scope.accessToken) : createClient();
};
