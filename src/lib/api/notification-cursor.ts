import { type CursorPayload } from './pagination';

/**
 * Cursor for a notification row. Sorts on `createdAt`, then `id` as tiebreaker.
 *
 * Kept in its own module, with no database import, so the pure encoding can be
 * tested without loading Postgres. It used to live in `notifications.ts`, which
 * imports `@/lib/db`: the test then paid for a full database module graph to
 * assert that a timestamp is formatted, and on a loaded machine that cold import
 * outlived the test timeout. A helper that only formats a string should not be
 * able to fail because a database driver is slow to load.
 */
export const notificationCursor = (row: { createdAt: Date; id: string }): CursorPayload => ({
  // `d` is part of the shared cursor shape; for notifications the date part of the
  // key is unused, so it mirrors the timestamp rather than inventing a third field.
  d: row.createdAt.toISOString().slice(0, 10),
  t: row.createdAt.toISOString(),
  i: row.id,
});
