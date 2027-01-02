'use server';

import { revalidatePath } from 'next/cache';
import { headers } from 'next/headers';

import { captureServerEvent } from '@/lib/analytics/posthog-server';
import { ensureProfile } from '@/lib/auth/session';
import { env } from '@/lib/env';
import { createClient } from '@/lib/supabase/server';
import { logger } from '@/lib/utils/logger';
import { AUTH_RATE_LIMITS, checkRateLimit, formatRetryAfter } from '@/lib/utils/rate-limit';
import {
  type ForgotPasswordInput,
  type LoginInput,
  type ResetPasswordInput,
  type SignupInput,
  forgotPasswordSchema,
  loginSchema,
  resetPasswordSchema,
  signupSchema,
} from '@/lib/validations/auth';

export type AuthActionResult = { error: string } | undefined;

/**
 * Signup outcome, distinct from the other auth actions because a successful
 * `signUp` call is not the same as a usable account.
 *
 * `needs_confirmation` means the account was just created and a confirmation
 * email is on its way. `account_exists` means the address already had an
 * account: Supabase deliberately hides that to prevent enumeration, returning
 * a synthetic user with an empty `identities` array and sending no mail at all.
 * Both used to report plain success, which is why "sign up again" produced a
 * success screen and no email.
 */
export type SignupActionResult =
  | { error: string }
  | { status: 'signed_in' }
  | { status: 'needs_confirmation'; email: string }
  | { status: 'account_exists'; email: string };

/**
 * Best-effort client IP for rate-limit keying. Trusts `x-forwarded-for` from
 * the platform's edge/proxy (Vercel and most hosts set this); falls back to
 * a shared bucket when absent (e.g. local dev without a proxy) rather than
 * failing open with no limiting.
 */
const getClientIp = async (): Promise<string> => {
  const headerList = await headers();
  const forwardedFor = headerList.get('x-forwarded-for');
  if (forwardedFor) return forwardedFor.split(',')[0]?.trim() ?? 'unknown';
  return headerList.get('x-real-ip') ?? 'unknown';
};

const rateLimitOrError = async (
  action: keyof typeof AUTH_RATE_LIMITS
): Promise<AuthActionResult> => {
  const ip = await getClientIp();
  const { limit, windowMs } = AUTH_RATE_LIMITS[action];
  const result = await checkRateLimit(`${action}:${ip}`, limit, windowMs);

  if (!result.allowed) {
    logger.warn(`[auth] Rate limit hit for ${action}`, { ip });
    return { error: `Too many attempts. Try again in ${formatRetryAfter(result.retryAfterMs)}.` };
  }

  return undefined;
};

/**
 * Maps Supabase's auth errors to messages a user can act on. The raw strings
 * ("Email not confirmed", "Invalid login credentials") are terse and, in the
 * unconfirmed case, give no hint about what to do next.
 */
const describeSignInError = (message: string): string => {
  const lower = message.toLowerCase();
  if (lower.includes('email not confirmed')) {
    return 'This account still needs email confirmation. Open the link we emailed you, then sign in.';
  }
  if (lower.includes('invalid login credentials')) {
    return 'Wrong email or password. If you just signed up, confirm your email first.';
  }
  if (lower.includes('too many requests') || lower.includes('rate limit')) {
    return 'Too many attempts. Wait a minute and try again.';
  }
  return message;
};

export const signInAction = async (input: LoginInput): Promise<AuthActionResult> => {
  const parsed = loginSchema.safeParse(input);
  if (!parsed.success) return { error: 'Invalid email or password' };

  const limited = await rateLimitOrError('login');
  if (limited) return limited;

  const supabase = await createClient();
  const { data, error } = await supabase.auth.signInWithPassword(parsed.data);
  if (error) return { error: describeSignInError(error.message) };

  if (data.user) {
    const profileError = await ensureProfile(supabase, data.user);
    if (profileError)
      logger.error(`[signInAction] Failed to sync profile: ${profileError.message}`);
    captureServerEvent(data.user.id, 'login_completed', { userId: data.user.id });
  }

  revalidatePath('/', 'layout');
  return undefined;
};

export const signUpAction = async (input: SignupInput): Promise<SignupActionResult> => {
  const parsed = signupSchema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Invalid input' };

  const limited = await rateLimitOrError('signup');
  if (limited) return limited;

  const supabase = await createClient();
  const { data, error } = await supabase.auth.signUp({
    email: parsed.data.email,
    password: parsed.data.password,
    options: {
      data: { full_name: parsed.data.full_name },
      emailRedirectTo: `${env.NEXT_PUBLIC_APP_URL}/auth/callback`,
    },
  });
  if (error) return { error: describeSignInError(error.message) };

  // With email confirmation enabled, Supabase returns a user and no session.
  // With it disabled, or for an already-registered address it will not reveal,
  // the shapes differ — so decide from the session, not from `data.user`.
  if (data.session) {
    if (data.user) {
      const profileError = await ensureProfile(supabase, data.user);
      if (profileError)
        logger.error(`[signUpAction] Failed to sync profile: ${profileError.message}`);
      captureServerEvent(data.user.id, 'signup_completed', { userId: data.user.id });
    }
    revalidatePath('/', 'layout');
    return { status: 'signed_in' };
  }

  // An already-registered address comes back as a user with no identities and
  // no session. Supabase sends nothing in that case, so saying "check your
  // email" would be a lie the user cannot act on.
  if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
    return { status: 'account_exists', email: parsed.data.email };
  }

  if (data.user) {
    captureServerEvent(data.user.id, 'signup_completed', { userId: data.user.id });
  }

  return { status: 'needs_confirmation', email: parsed.data.email };
};

export const forgotPasswordAction = async (
  input: ForgotPasswordInput
): Promise<AuthActionResult> => {
  const parsed = forgotPasswordSchema.safeParse(input);
  if (!parsed.success) return { error: 'Invalid email address' };

  const limited = await rateLimitOrError('forgotPassword');
  if (limited) return limited;

  const supabase = await createClient();
  const { error } = await supabase.auth.resetPasswordForEmail(parsed.data.email, {
    redirectTo: `${env.NEXT_PUBLIC_APP_URL}/auth/callback?next=/reset-password`,
  });

  // Always report success to the caller regardless of whether the email
  // exists — surfacing `error` here would let an attacker enumerate
  // registered accounts. Genuine delivery failures are still logged.
  if (error) logger.error(`[forgotPasswordAction] ${error.message}`);

  return undefined;
};

export const resetPasswordAction = async (input: ResetPasswordInput): Promise<AuthActionResult> => {
  const parsed = resetPasswordSchema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Invalid input' };

  const limited = await rateLimitOrError('resetPassword');
  if (limited) return limited;

  const supabase = await createClient();
  const { error } = await supabase.auth.updateUser({ password: parsed.data.password });
  if (error) return { error: error.message };

  revalidatePath('/', 'layout');
  return undefined;
};

export const signOutAction = async (): Promise<void> => {
  const supabase = await createClient();
  await supabase.auth.signOut();
  revalidatePath('/', 'layout');
};
