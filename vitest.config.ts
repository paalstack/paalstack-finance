import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';
import tsconfigPaths from 'vite-tsconfig-paths';

/**
 * A throwaway database for the tests that need real SQL.
 *
 * The rate limiter is a table now, so proving it works means running the upsert.
 * `RATE_LIMIT_TEST_DATABASE_URL` points at a disposable Postgres and the tests
 * skip without it; when it is set, `DATABASE_URL` is overridden here rather than
 * inside a `beforeAll`.
 *
 * That distinction cost a debugging round. `src/lib/db/index.ts` builds its client
 * at module scope, so `DATABASE_URL` must be right before any test file is
 * imported; assigning it in a `beforeAll` is too late, and the symptom is
 * `ECONNREFUSED` to the placeholder host, which reads like a missing database
 * rather than a misordered import. It is assigned on `process.env` directly
 * because Vitest's `test.env` only fills variables that are *unset* and will not
 * override one that already exists.
 *
 * Deliberately a separate variable from `DATABASE_URL`: a `.env.local` in the
 * repo must never be able to point a test suite at the app's real database.
 */
const testDatabaseUrl = process.env.RATE_LIMIT_TEST_DATABASE_URL;

if (testDatabaseUrl) process.env.DATABASE_URL = testDatabaseUrl;

export default defineConfig({
  plugins: [tsconfigPaths(), react()],
  test: {
    globals: true,
    environment: 'jsdom',
    /**
     * Placeholder env so a unit test can import a module that reads config.
     *
     * `src/lib/env.ts` validates on import, so any test that touches the auth,
     * database or Supabase layers failed to load without real secrets. None of
     * those values are used by a unit test: they exist to satisfy the schema, so
     * they are obviously fake rather than convincing.
     */
    env: {
      NEXT_PUBLIC_SUPABASE_URL: 'https://test.supabase.co',
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
      SUPABASE_SECRET_KEY: 'sb_secret_test',
      /**
       * Plan ids, so a unit test can resolve a plan without a developer's
       * `.env.local`.
       *
       * This block only fills variables that are *unset*, so a local run still
       * sees the real ids from `.env.local` while CI gets these. That asymmetry
       * is exactly what broke CI on 2027-01-02: `checkout-confirm.test.ts` read
       * `process.env.RAZORPAY_PLAN_PRO_MONTHLY` directly, which was a real id
       * locally and `undefined` on the runner, so the suite passed on one
       * machine and failed on the other with "Unknown plan".
       *
       * A test must not depend on the developer's environment. The ids here are
       * obviously fake; the test resolves them through `getRazorpayPlanId` and
       * asserts on whatever that returns, so either value works.
       */
      RAZORPAY_PLAN_PRO_MONTHLY: 'plan_test_pro_monthly',
      RAZORPAY_PLAN_PRO_YEARLY: 'plan_test_pro_yearly',
      RAZORPAY_PLAN_FAMILY_MONTHLY: 'plan_test_family_monthly',
      RAZORPAY_PLAN_FAMILY_YEARLY: 'plan_test_family_yearly',
      DATABASE_URL: testDatabaseUrl ?? 'postgresql://test:test@localhost:5432/test',
    },
    // Nothing fails CI just because a fresh feature area hasn't grown tests
    // yet — coverage is opt-in per module, not enforced repo-wide.
    passWithNoTests: true,
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    /**
     * `e2e/` is excluded explicitly.
     *
     * The e2e specs import `@playwright/test`, whose `test`/`expect` shadow
     * Vitest's. Vitest's include glob does not reach `e2e/` today, but the two
     * runners have collided once already (Playwright's default glob picked up the
     * Vitest files), so the boundary is stated rather than left to two globs
     * staying out of each other's way.
     */
    exclude: ['node_modules/', 'src/**/*.d.ts', '.next/', 'e2e/**'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      exclude: ['node_modules/', 'src/**/*.d.ts', '.next/'],
    },
  },
});
