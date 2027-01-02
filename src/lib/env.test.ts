// @vitest-environment node

import { describe, expect, it } from 'vitest';

/**
 * Environment validation at a build boundary.
 *
 * This file exists because a preview deploy failed on a secret that was set correctly.
 * The failure was not in the secret: Vercel withholds a Sensitive variable from
 * `vercel build` and substitutes the literal string `[SENSITIVE]`, which is 11
 * characters, and `CRON_SECRET` was validated at a minimum of 16. The schema was
 * right about the secret and wrong about what the build environment can see.
 *
 * The cases below are the ones that would have caught it before a deploy did, and the
 * one that must keep failing: a required secret is still strict, so a deployment that
 * genuinely cannot see its database URL refuses to boot rather than starting with a
 * placeholder.
 */

const VALID = {
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
  SUPABASE_SECRET_KEY: 'sb_secret_test',
  NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
};

/**
 * Imports the module fresh with the given environment.
 *
 * `env.ts` validates at module evaluation, so each case has to be a new import with
 * `vi.resetModules`. `skipValidation` is cleared because a test process may inherit it
 * from CI, which would make every case pass for the wrong reason.
 */
const loadEnv = async (overrides: Record<string, string | undefined>) => {
  const { vi } = await import('vitest');
  vi.resetModules();

  for (const key of [
    'DATABASE_URL',
    'SUPABASE_SECRET_KEY',
    'SUPABASE_ACCESS_TOKEN',
    'NEXT_PUBLIC_SUPABASE_URL',
    'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
    'CRON_SECRET',
    'AI_API_KEY',
    'RAZORPAY_KEY_SECRET',
    'SKIP_ENV_VALIDATION',
  ]) {
    delete process.env[key];
  }

  Object.assign(process.env, VALID, overrides);

  return import('./env');
};

describe('a Sensitive variable withheld from the build', () => {
  it('treats the Vercel placeholder as unset rather than as a bad secret', async () => {
    const { env } = await loadEnv({ CRON_SECRET: '[SENSITIVE]' });

    // The failure this replaces: `too_small, minimum 16, path ['CRON_SECRET']`.
    expect(env.CRON_SECRET).toBeUndefined();
  });

  it('still rejects a real secret that is too short', async () => {
    // A genuine 11-character secret is a genuine misconfiguration, and it must not be
    // waved through by the same relaxation that lets the placeholder through.
    //
    // The message is the library's generic "Invalid environment variables"; the field
    // is named in the structured error it logs, not in the thrown message, so the
    // assertion is on the throw rather than on the text.
    await expect(loadEnv({ CRON_SECRET: 'too-short-1' })).rejects.toThrow(
      /Invalid environment variables/
    );
  });

  it('accepts a real secret at the minimum length', async () => {
    const { env } = await loadEnv({ CRON_SECRET: 'x'.repeat(16) });
    expect(env.CRON_SECRET).toBe('x'.repeat(16));
  });

  it('applies to every optional secret, not only the cron one', async () => {
    const { env } = await loadEnv({
      AI_API_KEY: '[SENSITIVE]',
      RAZORPAY_KEY_SECRET: '[SENSITIVE]',
      SUPABASE_ACCESS_TOKEN: '[SENSITIVE]',
    });

    expect(env.AI_API_KEY).toBeUndefined();
    expect(env.RAZORPAY_KEY_SECRET).toBeUndefined();
    expect(env.SUPABASE_ACCESS_TOKEN).toBeUndefined();
  });

  it('leaves a real optional secret alone', async () => {
    const { env } = await loadEnv({ AI_API_KEY: 'sk-real-key' });
    expect(env.AI_API_KEY).toBe('sk-real-key');
  });
});

describe('a required secret', () => {
  it('still refuses to boot when it is missing', async () => {
    await expect(loadEnv({ DATABASE_URL: undefined })).rejects.toThrow();
  });

  it('is not relaxed by the placeholder rule', async () => {
    // The line that matters: a required variable must never be treated as absent.
    await expect(loadEnv({ DATABASE_URL: '[SENSITIVE]' })).rejects.toThrow();
  });
});

describe('the empty string', () => {
  it('reads as unset, which `emptyStringAsUndefined` already handled', async () => {
    const { env } = await loadEnv({ CRON_SECRET: '' });
    expect(env.CRON_SECRET).toBeUndefined();
  });
});
