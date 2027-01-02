import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright configuration.
 *
 * It did not exist, and `pnpm test:e2e` was therefore broken in a way that was
 * easy to miss: with no config, Playwright fell back to its default test glob
 * `**\/*.spec.ts`, found nothing matching, then picked up `src/**\/*.test.ts`,
 * imported Vitest's `describe`, and died with "No tests found". CI never ran the
 * script, so it failed quietly for as long as it existed.
 *
 * Two settings matter:
 *
 *   - `testDir` points at `e2e/`, which is outside `src/`, so Playwright can
 *     never collect a Vitest file again. The two runners use different globals and
 *     the collision is what broke the first time.
 *   - `webServer` builds and starts the app, so a spec runs against a real
 *     Next.js process rather than a mock. The e2e value here is the parts a unit
 *     test cannot see: route protection, redirects, real HTTP status codes.
 *
 * The specs must not need a database. They cover the boundary a request hits
 * before any query: unauthenticated redirects, the health endpoint, and the API
 * answering 401 in the error envelope. Anything that needs a session is an
 * integration test and belongs elsewhere.
 */
export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : [['list']],
  timeout: 30_000,
  expect: { timeout: 5_000 },

  use: {
    baseURL: 'http://127.0.0.1:3100',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },

  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],

  /**
   * A production build on a fixed port, not `next dev`.
   *
   * `next dev` compiles routes on first request, so the first spec to touch a page
   * pays a multi-second compile and intermittently trips the timeout. A build is
   * slower to start and every assertion after it is honest.
   *
   * `next start`, and the warning it prints about `output: 'standalone'` is
   * expected. Running `node .next/standalone/server.js` instead is the tidier
   * command and it silently breaks hydration: the standalone server does not serve
   * `.next/static` unless it is copied into the standalone directory, so pages
   * arrive with their JS chunks 404ing and every Suspense boundary stays on its
   * fallback. That failure mode is nasty here because the six status-code specs
   * still pass — only the two that assert rendered content fail. `next start`
   * serves the build as built and needs no copy step.
   *
   * `reuseExistingServer` is on outside CI so a local run against an already
   * running dev server does not fight for the port.
   */
  webServer: {
    command: 'pnpm build && pnpm start --port 3100',
    url: 'http://127.0.0.1:3100/api/health',
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    env: {
      // Same placeholders CI uses: enough to construct clients at import time,
      // never a real connection.
      SKIP_ENV_VALIDATION: 'true',
      NEXT_PUBLIC_APP_URL: 'http://127.0.0.1:3100',

      /**
       * The test database, when there is one, and this line is load-bearing.
       *
       * Without it `next start` loads `.env.local`, and on this machine that file
       * points at the production Supabase project. The billing spec seeds its
       * fixture with `TEST_DATABASE_URL` and the server then wrote to a different
       * database, so every case failed with a foreign-key violation that looked
       * like a bug in the webhook. Nothing was written to production only because
       * the fixture row was not there to reference - a test that happened to be
       * harmless rather than one that was safe.
       *
       * Passing it explicitly means the server under test always talks to the same
       * database the spec reads from. It is spread conditionally rather than set to
       * `undefined`, because Playwright types `env` as `Record<string, string>` and
       * a present-but-undefined key fails the type check. Unset means the key is
       * absent, which is exactly the previous behaviour.
       */
      ...(process.env.TEST_DATABASE_URL ? { DATABASE_URL: process.env.TEST_DATABASE_URL } : {}),
    },
  },
});
