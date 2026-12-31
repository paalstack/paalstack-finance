import { and, desc, eq, sql } from 'drizzle-orm';

import { db } from '@/lib/db';
import { notifications } from '@/lib/db/schema';

import { type CursorPayload } from './pagination';

/**
 * Notification reads and the two mark-read writes.
 *
 * There is no Server Action for notifications: nothing in the web app creates one
 * today, and the only writes are "mark read", which is a single `UPDATE` with no
 * balance effect and no family scope. So this module is the implementation rather
 * than a wrapper, unlike every other write in `lib/api`.
 *
 * Every query filters on `userId` explicitly. Notifications are personal even when
 * they reference a family — `familyId` on the row is context for the message, not
 * a sharing scope, and a family member reading another member's budget alert would
 * be a leak with no legitimate use.
 */

export const listNotifications = async (
  userId: string,
  options: { isRead?: boolean; limit: number; cursor?: CursorPayload | null }
) => {
  const filters = [eq(notifications.userId, userId)];

  if (options.isRead !== undefined) filters.push(eq(notifications.isRead, options.isRead));
  if (options.cursor) {
    filters.push(
      sql`(${notifications.createdAt}, ${notifications.id}) < (${options.cursor.t}::timestamptz, ${options.cursor.i}::uuid)`
    );
  }

  return db
    .select()
    .from(notifications)
    .where(and(...filters))
    .orderBy(desc(notifications.createdAt), desc(notifications.id))
    .limit(options.limit);
};

/** Cursor for a notification row. Sorts on `createdAt`, then `id` as tiebreaker. */
export const notificationCursor = (row: { createdAt: Date; id: string }): CursorPayload => ({
  // `d` is part of the shared cursor shape; for notifications the date part of the
  // key is unused, so it mirrors the timestamp rather than inventing a third field.
  d: row.createdAt.toISOString().slice(0, 10),
  t: row.createdAt.toISOString(),
  i: row.id,
});

export const unreadCount = async (userId: string): Promise<number> => {
  const [row] = await db
    .select({ count: sql<number>`count(*)` })
    .from(notifications)
    .where(and(eq(notifications.userId, userId), eq(notifications.isRead, false)));

  return Number(row?.count ?? 0);
};

/**
 * Marks one notification read, returning the row or `null`.
 *
 * `null` covers both "no such notification" and "not yours", and the route turns
 * both into 404. Distinguishing them would confirm the existence of another user's
 * notification id.
 *
 * Already-read rows are updated again rather than skipped: the caller asked for
 * this row to be read, it is read, and a 200 is the truthful answer. Returning 409
 * would make a retried request fail on its own success.
 */
export const markNotificationRead = async (userId: string, id: string) => {
  const [row] = await db
    .update(notifications)
    .set({ isRead: true, readAt: new Date(), updatedAt: new Date() })
    .where(and(eq(notifications.id, id), eq(notifications.userId, userId)))
    .returning();

  return row ?? null;
};

/**
 * Marks every unread notification read, returning how many changed.
 *
 * `lt(readAt, now)` is not the filter; `isRead = false` is. A row can have a
 * `read_at` from a previous mark and still be `is_read = true`, so filtering on
 * `readAt` alone would re-touch rows and report a count that does not match what
 * the client's badge was showing.
 */
export const markAllNotificationsRead = async (userId: string): Promise<number> => {
  const rows = await db
    .update(notifications)
    .set({ isRead: true, readAt: new Date(), updatedAt: new Date() })
    .where(and(eq(notifications.userId, userId), eq(notifications.isRead, false)))
    .returning({ id: notifications.id });

  return rows.length;
};
