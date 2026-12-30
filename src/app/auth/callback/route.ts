import { NextResponse } from 'next/server';

import { createClient as createServerSupabaseClient } from '@/lib/supabase/server';
import { logger } from '@/lib/utils/logger';

/**
 * Supabase auth redirect target. Handles every shape Supabase can hand us:
 *
 *   ?code=...                  PKCE code exchange (default flow, OAuth)
 *   ?token_hash=...&type=...   token-hash verification — what the email
 *                              templates now emit via `{{ .TokenHash }}`
 *   #access_token=...          implicit flow puts tokens in the URL *fragment*,
 *                              which never reaches the server. Those land on
 *                              the client bridge page instead (see below).
 *   ?error=...                 Supabase rejected the link outright
 *
 * The fragment case is why this file previously reported valid links as
 * expired: the tokens were in the fragment, the server saw nothing, and it
 * fell through to the error branch. Email templates were switched to
 * `.TokenHash` so links arrive in the query string, and anything still using
 * the old implicit shape is forwarded to a client page that can read it.
 */

const OTP_TYPES = ['signup', 'email', 'recovery', 'email_change', 'invite'] as const;
type OtpType = (typeof OTP_TYPES)[number];

const isOtpType = (value: string | null): value is OtpType =>
  value !== null && (OTP_TYPES as readonly string[]).includes(value);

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

  if (tokenHash && isOtpType(type)) {
    const { error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type });
    if (!error) {
      // Password recovery links must land on the reset form, not the dashboard.
      const destination = type === 'recovery' ? '/reset-password' : next;
      return NextResponse.redirect(`${origin}${destination}`);
    }
    logger.warn(`[auth/callback] OTP verify failed: ${error.message}`);
  }

  // No usable query parameters. An implicit-flow link carries its tokens in
  // the fragment, so hand the browser to a page that can read them rather than
  // declaring the link dead.
  if (!code && !tokenHash && !providerError) {
    return NextResponse.redirect(
      `${origin}/auth/callback/session?next=${encodeURIComponent(next)}`
    );
  }

  return NextResponse.redirect(
    `${origin}/login?error=${encodeURIComponent(
      'That confirmation link has expired or was already used. Sign in, or sign up again to get a fresh one.'
    )}`
  );
};
