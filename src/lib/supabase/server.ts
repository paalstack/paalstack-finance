import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';

import { env } from '@/lib/env';

export const createClient = async () => {
  const cookieStore = await cookies();

  return createServerClient(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
    {
      cookies: {
        getAll: () => cookieStore.getAll(),
        setAll: (cookiesToSet) => {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            );
          } catch {
            // `setAll` was called from a Server Component, where cookies are read-only.
            // Safe to ignore: proxy.ts (middleware) already refreshes the session on every request.
          }
        },
      },
    }
  );
};

/**
 * A server client authenticated by a bearer access token instead of cookies.
 *
 * This exists for the REST layer. A React Native app has no cookie jar, and the
 * MCP server has no browser session at all, so both send
 * `Authorization: Bearer <access token>` and every read has to run as that user.
 *
 * The token is attached to the client rather than decoded locally. A locally
 * decoded JWT is an unverified claim: anyone can put any `sub` in a string they
 * signed with a key of their own. Attaching it makes the Supabase client send
 * it, so RLS evaluates `auth.uid()` against a token the server verified, and an
 * invalid token fails the request instead of impersonating a user.
 *
 * Writes do not depend on this either way: `auth.getUser()` on a forged token
 * returns no user, and the ownership predicates query with an explicit
 * `userId`. This is defence in depth, not a replacement for that.
 */
export const createClientWithToken = (accessToken: string) =>
  createServerClient(env.NEXT_PUBLIC_SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, {
    cookies: {
      getAll: () => [],
      setAll: () => {
        // A token-authenticated client must never write cookies: there is no
        // browser to receive them, and writing would leak one caller's session
        // into another's response.
      },
    },
    global: {
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  });
