import { createClient } from '@supabase/supabase-js';

import { env } from '@/lib/env';

/**
 * A Supabase client holding the service-role secret, for the few operations that no
 * user session can perform.
 *
 * There is exactly one today: deleting the `auth.users` row when somebody closes
 * their account. A user cannot delete their own auth record through the anon client -
 * Supabase does not expose that to `authenticated` - so the server has to do it with
 * the secret key.
 *
 * That is a sharp tool, and the file is deliberately small because of it. The client
 * bypasses RLS entirely, so every call made with it has to be a call that has already
 * established who the caller is and what they are allowed to touch. It is never
 * constructed in a request path that has not authenticated first, and it is never
 * handed to code that takes a user id from the request body.
 *
 * `persistSession: false` and `autoRefreshToken: false` because this client lives for
 * one call inside a serverless invocation. Letting it start a refresh timer would keep
 * the process alive and do nothing useful.
 */
export const createAdminSupabaseClient = () =>
  createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SECRET_KEY, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
