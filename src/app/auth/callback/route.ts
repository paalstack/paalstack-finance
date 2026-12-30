import { NextResponse } from 'next/server';

import { createClient as createServerSupabaseClient } from '@/lib/supabase/server';
import { logger } from '@/lib/utils/logger';

/**
 * Supabase auth redirect target. Handles three shapes:
 *
 *   ?code=...            PKCE code exchange (default flow, email confirm + OAuth)
 *   ?token_hash=...&type=...  token-hash verification (expired-link tolerant)
 *   ?error=...&error_description=...  Supabase rejected the link outright
 *
 * Every branch lands the user on a page with a readable message. The old
 * version silently dropped anything that was not `code`, so an expired or
 * already-used confirmation link sent the user back to /login with no
 * explanation and a dead "email not confirmed" error at the next sign-in.
 */
export const GET = async (request: Request) => {
  const { searchParams, origin } = new URL(request.url);
  const code = searchParams.get('code');
  const tokenHash = searchParams.get('token_hash');
  const type = searchParams.get('type');
  const next = searchParams.get('next') ?? '/dashboard';
  const supabase = await createServerSupabaseClient();

  const providerError = searchParams.get('error_description') ?? searchParams.get('error');
  if (providerError) {
    logger.warn(`[auth/callback] Provider error: ${providerError}`);
    return NextResponse.redirect(
      `${origin}/login?error=${encodeURIComponent('That link is no longer valid. Request a new one.')}`
    );
  }

  if (code) {
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    if (!error) return NextResponse.redirect(`${origin}${next}`);
    logger.warn(`[auth/callback] Code exchange failed: ${error.message}`);
  }

  if (tokenHash && type) {
    const { error } = await supabase.auth.verifyOtp({
      token_hash: tokenHash,
      type: type as 'signup' | 'email' | 'recovery' | 'email_change' | 'invite',
    });
    if (!error) {
      // Password recovery links must land on the reset form, not the dashboard.
      const destination = type === 'recovery' ? '/reset-password' : next;
      return NextResponse.redirect(`${origin}${destination}`);
    }
    logger.warn(`[auth/callback] OTP verify failed: ${error.message}`);
  }

  return NextResponse.redirect(
    `${origin}/login?error=${encodeURIComponent(
      'That confirmation link has expired or was already used. Sign in, or sign up again to get a fresh one.'
    )}`
  );
};
