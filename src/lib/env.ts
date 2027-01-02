import { createEnv } from '@t3-oss/env-nextjs';
import { z } from 'zod';

/**
 * What Vercel writes into the build environment for a Sensitive variable.
 *
 * A variable marked Sensitive in the Vercel dashboard is deliberately withheld from
 * `vercel build`: the CLI writes the literal string `[SENSITIVE]` in its place so a
 * build script cannot print the value into a log. At runtime the real value is
 * injected as normal, which is the entire point of the setting.
 *
 * That placeholder is 11 characters. `CRON_SECRET` was validated at `min(16)`, so the
 * Preview Deploy job failed with
 *
 *     Invalid environment variables: [{ code: 'too_small', minimum: 16,
 *       path: ['CRON_SECRET'] }]
 *
 * on a secret the operator had set correctly and never typed into a form. The schema
 * was not wrong about the secret; it was wrong to believe the build environment could
 * see it. Seen on 2027-01-02 on PR #23, the first pull request this repo ever sent
 * through the Preview Deploy job - every earlier run of that workflow was a push to
 * `main`, which is the Production environment, where the same secret is stored as
 * `encrypted` and is visible to the build.
 */
const VERCEL_SENSITIVE_PLACEHOLDER = '[SENSITIVE]';

/**
 * An optional secret, where "the build cannot see it" reads as "not set".
 *
 * Applied only to optional variables, never to a required one. That line is the whole
 * design: a deployment that cannot see `DATABASE_URL` should still refuse to boot,
 * because starting with a fabricated value is worse than failing. But every variable
 * below is already optional, every caller already handles absence, and a placeholder
 * is absence - not a malformed value.
 *
 * `emptyStringAsUndefined` further down already covers the empty string, which is what
 * an unset shell variable expands to. This covers the one other value that means the
 * same thing.
 */
const optionalSecret = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess(
    (value) => (value === VERCEL_SENSITIVE_PLACEHOLDER ? undefined : value),
    schema.optional()
  );

export const env = createEnv({
  server: {
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    DATABASE_URL: z.string().url('DATABASE_URL must be a valid PostgreSQL connection string'),
    SUPABASE_SECRET_KEY: z.string().min(1),
    SUPABASE_ACCESS_TOKEN: optionalSecret(z.string().min(1)),

    // AI insights — optional until a provider is wired up. lib/ai throws a
    // clear NotConfiguredError at call time when these are unset, rather
    // than silently returning fake data. `openrouter`/`nvidia` are
    // OpenAI-compatible providers with generous free-tier models.
    AI_PROVIDER: z.enum(['openai', 'openrouter', 'nvidia']).optional(),
    AI_API_KEY: optionalSecret(z.string().min(1)),
    AI_MODEL: z.string().min(1).default('meta-llama/llama-3.3-70b-instruct:free'),
    AI_BASE_URL: z.url().optional(),

    // Speech to text for voice capture — optional, and separate from the chat
    // provider above. OpenRouter and NVIDIA NIM serve no transcription
    // endpoint, so pointing voice at AI_PROVIDER would fail at the first
    // recording. Any OpenAI-compatible /v1/audio/transcriptions endpoint works:
    // OpenAI itself, Groq's Whisper, or a local faster-whisper server.
    TRANSCRIBE_BASE_URL: z.url().optional(),
    TRANSCRIBE_API_KEY: optionalSecret(z.string().min(1)),
    TRANSCRIBE_MODEL: z.string().min(1).default('whisper-1'),
    TRANSCRIBE_LANGUAGE: z.string().min(2).max(5).optional(),

    // Email delivery via Resend — optional. lib/email degrades gracefully when
    // unset: invite creation still succeeds and returns a shareable accept link.
    RESEND_API_KEY: optionalSecret(z.string().min(1)),
    RESEND_FROM_EMAIL: z.string().min(1).default('PaalMoney <onboarding@paalstack.com>'),

    // Shared secret for the scheduled endpoints. Vercel sends it as a bearer
    // token when the invocation comes from a cron; anything else is rejected.
    // Optional so a local checkout does not need it, and the route answers 503
    // rather than running unprotected when it is unset.
    CRON_SECRET: optionalSecret(z.string().min(16)),

    // Error monitoring via Sentry — optional. No-ops entirely when unset.
    SENTRY_DSN: z.url().optional(),
    SENTRY_ORG: z.string().min(1).optional(),
    SENTRY_PROJECT: z.string().min(1).optional(),
    SENTRY_AUTH_TOKEN: optionalSecret(z.string().min(1)),

    // Product analytics via PostHog — optional. lib/analytics no-ops (with a
    // dev-only debug log) until this is set.
    POSTHOG_KEY: z.string().min(1).optional(),
    POSTHOG_HOST: z.url().default('https://us.i.posthog.com'),

    // Razorpay-backed billing — optional. lib/billing degrades gracefully when
    // unset: checkout throws ExternalServiceError instead of silently no-oping,
    // consistent with lib/ai and lib/email.
    //
    // Razorpay and Stripe model recurring billing differently, which is why the
    // shape here differs from a straight rename. Stripe Checkout takes a *price*;
    // Razorpay takes a *plan* you create once in the dashboard, and a subscription
    // is then created against it. So these are plan ids (`plan_...`), not prices.
    RAZORPAY_KEY_ID: z.string().min(1).optional(),
    RAZORPAY_KEY_SECRET: optionalSecret(z.string().min(1)),
    /**
     * The outgoing secret during a Razorpay key rotation.
     *
     * Kept as an accepted variable so an existing deployment's `.env` does not
     * fail validation, but nothing reads it. It existed to let the Checkout
     * callback accept a signature signed with either secret; the callback no
     * longer verifies that signature at all (see `lib/billing/checkout-confirm.ts`),
     * and the webhook has its own `RAZORPAY_WEBHOOK_SECRET`. Left in place rather
     * than deleted so a rotation in progress does not break a running deploy.
     */
    RAZORPAY_KEY_SECRET_PREVIOUS: optionalSecret(z.string().min(1)),
    RAZORPAY_WEBHOOK_SECRET: optionalSecret(z.string().min(1)),
    RAZORPAY_PLAN_PRO_MONTHLY: z.string().min(1).optional(),
    RAZORPAY_PLAN_PRO_YEARLY: z.string().min(1).optional(),
    RAZORPAY_PLAN_FAMILY_MONTHLY: z.string().min(1).optional(),
    RAZORPAY_PLAN_FAMILY_YEARLY: z.string().min(1).optional(),
  },

  client: {
    NEXT_PUBLIC_APP_URL: z.url().default('http://localhost:3000'),
    NEXT_PUBLIC_APP_NAME: z.string().min(1).default('PaalMoney'),
    NEXT_PUBLIC_DEBUG_MODE: z
      .string()
      .transform((val) => val === 'true')
      .default(false),
    NEXT_PUBLIC_SUPABASE_URL: z.url(),
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: z.string().min(1),
    // Razorpay Checkout runs in the browser and is constructed with the key id.
    // That is public by design — the secret stays server-side and is what signs
    // every API call. Public rather than fetched from the checkout response so the
    // Checkout script can be loaded before the user picks a plan.
    NEXT_PUBLIC_RAZORPAY_KEY_ID: z.string().min(1).optional(),
    NEXT_PUBLIC_SENTRY_DSN: z.url().optional(),
    NEXT_PUBLIC_POSTHOG_KEY: z.string().min(1).optional(),
    NEXT_PUBLIC_POSTHOG_HOST: z.url().default('https://us.i.posthog.com'),
  },

  runtimeEnv: {
    NODE_ENV: process.env.NODE_ENV,
    DATABASE_URL: process.env.DATABASE_URL,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY,
    SUPABASE_ACCESS_TOKEN: process.env.SUPABASE_ACCESS_TOKEN,
    AI_PROVIDER: process.env.AI_PROVIDER,
    AI_API_KEY: process.env.AI_API_KEY,
    AI_MODEL: process.env.AI_MODEL,
    AI_BASE_URL: process.env.AI_BASE_URL,
    TRANSCRIBE_BASE_URL: process.env.TRANSCRIBE_BASE_URL,
    TRANSCRIBE_API_KEY: process.env.TRANSCRIBE_API_KEY,
    TRANSCRIBE_MODEL: process.env.TRANSCRIBE_MODEL,
    TRANSCRIBE_LANGUAGE: process.env.TRANSCRIBE_LANGUAGE,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    RESEND_FROM_EMAIL: process.env.RESEND_FROM_EMAIL,
    CRON_SECRET: process.env.CRON_SECRET,
    SENTRY_DSN: process.env.SENTRY_DSN,
    SENTRY_ORG: process.env.SENTRY_ORG,
    SENTRY_PROJECT: process.env.SENTRY_PROJECT,
    SENTRY_AUTH_TOKEN: process.env.SENTRY_AUTH_TOKEN,
    POSTHOG_KEY: process.env.POSTHOG_KEY,
    POSTHOG_HOST: process.env.POSTHOG_HOST,
    RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID,
    RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET,
    RAZORPAY_KEY_SECRET_PREVIOUS: process.env.RAZORPAY_KEY_SECRET_PREVIOUS,
    RAZORPAY_WEBHOOK_SECRET: process.env.RAZORPAY_WEBHOOK_SECRET,
    RAZORPAY_PLAN_PRO_MONTHLY: process.env.RAZORPAY_PLAN_PRO_MONTHLY,
    RAZORPAY_PLAN_PRO_YEARLY: process.env.RAZORPAY_PLAN_PRO_YEARLY,
    RAZORPAY_PLAN_FAMILY_MONTHLY: process.env.RAZORPAY_PLAN_FAMILY_MONTHLY,
    RAZORPAY_PLAN_FAMILY_YEARLY: process.env.RAZORPAY_PLAN_FAMILY_YEARLY,
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
    NEXT_PUBLIC_APP_NAME: process.env.NEXT_PUBLIC_APP_NAME,
    NEXT_PUBLIC_DEBUG_MODE: process.env.NEXT_PUBLIC_DEBUG_MODE,
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
    NEXT_PUBLIC_RAZORPAY_KEY_ID: process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
    NEXT_PUBLIC_SENTRY_DSN: process.env.NEXT_PUBLIC_SENTRY_DSN,
    NEXT_PUBLIC_POSTHOG_KEY: process.env.NEXT_PUBLIC_POSTHOG_KEY,
    NEXT_PUBLIC_POSTHOG_HOST: process.env.NEXT_PUBLIC_POSTHOG_HOST,
  },

  emptyStringAsUndefined: true,

  // Lets CI run `next build`/`tsc` for lint/type/bundle checks without real
  // secrets (Preview/Production deploys on Vercel always have the real env
  // set, so this never masks a genuine misconfiguration there).
  skipValidation: process.env.SKIP_ENV_VALIDATION === 'true',
});
