import { index, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Counters behind the shared sliding-window rate limiter.
 *
 * One row per `(key, window_start)`. A row counts the calls in the window that
 * began at `window_start`, and the limiter advances to a new row when that window
 * elapses. Nothing here identifies a person: the key is a caller id the limiter
 * built (`api:write:<uuid>`, `ai-chat:<uuid>`, `login:<ip>`), and there is no
 * foreign key to `profiles` on purpose — a limiter must still count a call from a
 * token whose user was deleted a moment ago, and a `SET NULL` cascade would erase
 * the count while the caller keeps hammering.
 *
 * Why a table and not Redis: the limiter had to stop being per-process, and the
 * one store this deployment already has is Postgres. A single upsert is atomic
 * and the row is small, so a fixed-window counter costs one round trip per
 * request. The tradeoff is honest: a busy process now does one database write per
 * rate-limited call, which is why the ceilings are generous enough that a real
 * client never reaches them.
 */
export const rateLimits = pgTable(
  'rate_limits',
  {
    /** The limiter's key: action name plus caller id. */
    key: text('key').primaryKey(),
    /** Unix ms when the current window opened. Part of the key, so a new window is a new row. */
    windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
    /** Calls seen in this window. */
    count: integer('count').notNull().default(0),
    /** When this row was last touched, so stale rows can be swept. */
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('rate_limits_updated_at_idx').on(table.updatedAt)]
);

export type RateLimit = typeof rateLimits.$inferSelect;
