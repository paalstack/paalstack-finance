// @vitest-environment node

import { beforeAll, describe, expect, it } from 'vitest';

import { checkRateLimit, formatRetryAfter } from './rate-limit';

/**
 * These run against a real Postgres, because the limiter is now SQL.
 *
 * The old suite used fake timers against a `Map`, which was honest for a `Map`
 * and useless for a statement: what needs proving now is that the upsert resets a
 * window, increments inside a live one, and cannot let two callers both pass on
 * the last unit. A mock cannot show any of that.
 *
 * `RATE_LIMIT_TEST_DATABASE_URL` points at a throwaway instance. The suite is
 * skipped rather than failed when it is unset, so a checkout without a database
 * still runs the rest of the unit tests. It is deliberately a different variable
 * from `DATABASE_URL` so this can never touch the app's database by inheriting an
 * env file.
 *
 * That skip is also the trap it caused: this comment claimed "CI sets it" for as
 * long as the suite existed, and CI did not. The job ran green while the ten
 * parallel calls test below never executed. CI now provisions a Postgres service,
 * migrates it, and asserts this file's skip count is zero, so the claim is
 * enforced rather than written down.
 *
 * Setup, the same three commands CI runs:
 *   docker run -d --name pf-ci-pg -e POSTGRES_PASSWORD=test \
 *     -e POSTGRES_DB=ratelimit -p 55432:5432 postgres:16-alpine
 *   psql "$URL" -v ON_ERROR_STOP=1 -q -f scripts/ci-db-bootstrap.sql
 *   DATABASE_URL="$URL" pnpm db:migrate
 */
const url = process.env.RATE_LIMIT_TEST_DATABASE_URL;

/**
 * Every key in this file is namespaced, and nothing calls the global reset.
 *
 * The first version called `resetRateLimits()` in `beforeEach`, and it failed
 * only when both limiter suites ran together: Vitest runs test *files* in
 * parallel workers, so one file's reset wiped the other's counters mid-flood.
 * The symptom was a flood that was not refused and a race that allowed four of
 * three, which looks exactly like a broken limiter. It was a broken test.
 *
 * A unique namespace per run is the isolation. The table is append-only from this
 * file's point of view, and `sweepStaleRows` is what keeps it from growing.
 */
const ns = `t-${process.pid}-${Date.now().toString(36)}`;
const key = (name: string) => `${ns}:${name}`;

describe.skipIf(!url)('checkRateLimit against Postgres', () => {
  beforeAll(async () => {
    const { default: postgres } = await import('postgres');
    const sql = postgres(url as string, { prepare: false });
    await sql.unsafe(`
      CREATE TABLE IF NOT EXISTS rate_limits (
        key text PRIMARY KEY NOT NULL,
        window_start timestamp with time zone NOT NULL,
        count integer DEFAULT 0 NOT NULL,
        updated_at timestamp with time zone NOT NULL DEFAULT now()
      );
    `);
    await sql.end();
  });

  it('allows the first attempt and counts down the remaining budget', async () => {
    const first = await checkRateLimit(key('first'), 3, 60_000);
    expect(first.allowed).toBe(true);
    expect(first.remaining).toBe(2);

    const second = await checkRateLimit(key('first'), 3, 60_000);
    expect(second.allowed).toBe(true);
    expect(second.remaining).toBe(1);
  });

  it('blocks once the limit is reached and reports the wait', async () => {
    for (let i = 0; i < 3; i += 1) await checkRateLimit(key('block'), 3, 60_000);

    const blocked = await checkRateLimit(key('block'), 3, 60_000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterMs).toBeGreaterThan(0);
    expect(blocked.retryAfterMs).toBeLessThanOrEqual(60_000);
  });

  it('keeps separate buckets per key so one user cannot lock out another', async () => {
    for (let i = 0; i < 3; i += 1) await checkRateLimit(key('login:1.1.1.1'), 3, 60_000);

    expect((await checkRateLimit(key('login:1.1.1.1'), 3, 60_000)).allowed).toBe(false);
    expect((await checkRateLimit(key('login:2.2.2.2'), 3, 60_000)).allowed).toBe(true);
  });

  it('restarts the window once it has elapsed', async () => {
    // A one-millisecond window is already expired on the next call, which
    // exercises the reset branch without waiting a real minute.
    const first = await checkRateLimit(key('window'), 1, 1);
    expect(first.allowed).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 10));

    const after = await checkRateLimit(key('window'), 1, 1);
    expect(after.allowed).toBe(true);
    expect(after.remaining).toBe(0);
  });

  it('does not let concurrent callers both pass on the last unit', async () => {
    // The race the in-memory limiter could not have: ten parallel calls against a
    // limit of three. Exactly three may pass, and the count must not be lost to a
    // read-then-write gap. This is the whole reason the limiter moved to SQL.
    const results = await Promise.all(
      Array.from({ length: 10 }, () => checkRateLimit(key('race'), 3, 60_000))
    );

    expect(results.filter((result) => result.allowed)).toHaveLength(3);
  });

  it('writes the counter where another connection can see it', async () => {
    // Per-process state could not do this, and it is the property a serverless
    // instance depends on: the count is in the database, not in this process.
    await checkRateLimit(key('shared'), 2, 60_000);

    const { default: postgres } = await import('postgres');
    const sql = postgres(url as string, { prepare: false });
    const [row] = await sql<{ count: number }[]>`
      SELECT count FROM rate_limits WHERE key = ${key('shared')}
    `;
    await sql.end();

    expect(Number(row?.count)).toBe(1);
  });
});

describe('formatRetryAfter', () => {
  it('reports seconds under a minute and minutes above it', () => {
    expect(formatRetryAfter(1_500)).toBe('2s');
    expect(formatRetryAfter(90_000)).toBe('2m');
  });
});
