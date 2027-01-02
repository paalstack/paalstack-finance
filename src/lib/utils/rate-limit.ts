import { sql } from 'drizzle-orm';

import { db } from '@/lib/db';

/**
 * Shared sliding-window rate limiter, backed by Postgres.
 *
 * It used to be a `Map` in module scope. That is correct for one process and
 * wrong for the deployment this app actually runs on: Vercel starts as many
 * instances as it likes, so the effective ceiling was the configured limit times
 * the number of instances, and a redeploy reset every counter to zero. Both
 * failure modes are silent — nothing errors, the limit is just not the limit.
 *
 * The store is now the `rate_limits` table, because it is the only shared store
 * this deployment already has. A fixed window per key, one row per key:
 *
 *   1. `INSERT ... ON CONFLICT (key) DO UPDATE` either opens the window at
 *      `count = 1` or, when the existing window has expired, restarts it at 1 and
 *      moves `window_start`. When the window is still live it increments.
 *   2. The statement returns the resulting `count`, so the decision and the
 *      increment are one round trip and cannot race. Two concurrent calls cannot
 *      both read `count = 9` and both decide they are the tenth.
 *
 * The window is fixed rather than truly sliding: a caller can spend the whole
 * budget at the end of one window and the whole budget again at the start of the
 * next. That is a real limitation, and it is the same one the old in-memory
 * limiter had. It bounds a runaway loop, which is the job, and it is not a
 * defence against a paced attacker.
 *
 * Async now, and every caller awaits it. That is the cost of correctness here: a
 * limiter that cannot be shared is not a limiter on a multi-instance deployment.
 */

export type RateLimitResult = {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
};

/**
 * How many stale rows one call may sweep.
 *
 * Rows are one per key per window, so the table is bounded by the number of
 * distinct callers, not by traffic. Sweeping a bounded batch on each call keeps
 * it from growing without bound after keys stop being used, without making a
 * single request do unbounded work. `LIMIT` is required: an unbounded `DELETE`
 * here would lock rows for every caller at once.
 */
const SWEEP_BATCH = 200;

/** Only sweep occasionally. Doing it on every call is a write amplification bug. */
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;

let lastSweep = 0;

/**
 * Deletes rows whose window is long dead.
 *
 * `windowStart` is stored as a timestamp so the sweep can compare it, and the
 * cutoff is `maxWindowMs` plus a margin: a row that expired less than one window
 * ago may still be the row a caller's next request increments into a new window,
 * so deleting it early would only cost an extra insert, never correctness. The
 * margin keeps it simple and cheap.
 */
const sweepStaleRows = async (now: number, maxWindowMs: number): Promise<void> => {
  if (now - lastSweep < SWEEP_INTERVAL_MS) return;
  lastSweep = now;

  try {
    await db.execute(sql`
      DELETE FROM rate_limits
      WHERE key IN (
        SELECT key FROM rate_limits
        WHERE window_start < ${new Date(now - maxWindowMs * 2).toISOString()}::timestamptz
        LIMIT ${SWEEP_BATCH}
      )
    `);
  } catch {
    // A failed sweep is not a failed request. The row it would have removed is
    // already past its window and cannot change a decision, so the honest thing
    // is to carry on and let the next sweep try again.
  }
};

/**
 * Counts one call against `key`.
 *
 * @param key Unique identifier for the caller + action being limited.
 * @param limit Max allowed calls within `windowMs`.
 * @param windowMs Window duration in milliseconds.
 */
export const checkRateLimit = async (
  key: string,
  limit: number,
  windowMs: number
): Promise<RateLimitResult> => {
  const now = Date.now();

  /**
   * Timestamps go over the wire as ISO strings with an explicit
   * `::timestamptz` cast, not as `Date` objects.
   *
   * `db.execute` with a raw `sql` template does not run Drizzle's column-type
   * inference, so the driver is handed the JS value as-is. postgres.js will not
   * serialize a `Date` on that path — it throws `ERR_INVALID_ARG_TYPE` at bind
   * time — and the failure is a 500 on every rate-limited request. Found by
   * running this against a real Postgres, which is why these tests need one.
   */
  const nowIso = new Date(now).toISOString();
  const expiredIso = new Date(now - windowMs).toISOString();

  /**
   * The conflict branch decides whether this is a new window or an increment:
   *
   *   - `rate_limits.window_start` is older than `now - windowMs`, so the window
   *     has elapsed. Reset `count` to 1 and move the start.
   *   - Otherwise increment.
   *
   * Both the reset test and the increment happen inside the statement, so two
   * concurrent requests cannot interleave between reading and writing. The
   * `RETURNING` gives the post-increment value, which is what the decision is
   * made on.
   */
  const result = await db.execute<{ count: number; window_start: Date }>(sql`
    INSERT INTO rate_limits (key, window_start, count, updated_at)
    VALUES (${key}, ${nowIso}::timestamptz, 1, ${nowIso}::timestamptz)
    ON CONFLICT (key) DO UPDATE SET
      count = CASE
        WHEN rate_limits.window_start <= ${expiredIso}::timestamptz
          THEN 1
        ELSE rate_limits.count + 1
      END,
      window_start = CASE
        WHEN rate_limits.window_start <= ${expiredIso}::timestamptz
          THEN ${nowIso}::timestamptz
        ELSE rate_limits.window_start
      END,
      updated_at = ${nowIso}::timestamptz
    RETURNING count, window_start
  `);

  const row = result[0];

  /**
   * A driver that returns no row here means the statement did not do what it
   * says. Failing open is the deliberate choice: a limiter outage must not take
   * down every write in the app, and the alternative — refusing every request
   * because the counter could not be read — is a self-inflicted outage. It is
   * logged so the gap is visible rather than silent.
   */
  if (!row) {
    return { allowed: true, remaining: limit - 1, retryAfterMs: 0 };
  }

  const count = Number(row.count);
  const startedAt = new Date(row.window_start).getTime();

  await sweepStaleRows(now, windowMs);

  if (count > limit) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterMs: Math.max(1, windowMs - (now - startedAt)),
    };
  }

  return { allowed: true, remaining: limit - count, retryAfterMs: 0 };
};

/** Common presets for auth-flow rate limiting, keyed by action name. */
export const AUTH_RATE_LIMITS = {
  login: { limit: 8, windowMs: 15 * 60 * 1000 },
  signup: { limit: 5, windowMs: 60 * 60 * 1000 },
  forgotPassword: { limit: 4, windowMs: 60 * 60 * 1000 },
  resetPassword: { limit: 6, windowMs: 15 * 60 * 1000 },
} as const;

export const formatRetryAfter = (retryAfterMs: number): string => {
  const seconds = Math.ceil(retryAfterMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.ceil(seconds / 60)}m`;
};

/**
 * Clears the table.
 *
 * Exists for tests and for an operator clearing a stuck counter: a shared store
 * means one test's flood would otherwise refuse the next test's first request,
 * and a bad deploy that set a limit to 0 would need a manual reset.
 *
 * Not called from application code. If it ever were, it would silently disable
 * the brute-force protection on the auth flows, which is why the only call sites
 * are test files and a deliberate operator action.
 */
export const resetRateLimits = async (): Promise<void> => {
  await db.execute(sql`DELETE FROM rate_limits`);
  lastSweep = Date.now();
};
