import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { families } from './families';
import { profiles } from './profiles';

export const notificationTypeEnum = pgEnum('notification_type', [
  'budget_alert',
  'loan_due',
  'emi_reminder',
  'low_balance',
  'family_invite',
  'subscription',
  'ai_insight',
  'system',
  /**
   * The guardian's own alerts, which are the reason the product exists.
   *
   * `bounce_risk` is separate from `loan_due` because the two say different things: a
   * loan due is a date approaching, and a bounce risk is a specific debit that will
   * fail because the money is not projected to be there. Collapsing them would make
   * the one alert that matters indistinguishable from the one that does not.
   */
  'bounce_risk',
  'salary_plan',
  'weekly_verdict',
]);

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    familyId: uuid('family_id').references(() => families.id, { onDelete: 'set null' }),
    type: notificationTypeEnum('type').notNull(),
    title: text('title').notNull(),
    message: text('message').notNull(),
    data: jsonb('data'),
    /**
     * The producer's stable identity for this alert, e.g. `account:<id>:<day>`.
     *
     * Promoted out of `data` into a column so a partial unique index can enforce
     * "one unread alert per key". The producers used to check-then-insert, which
     * two overlapping runs can both pass; a duplicate alert is the failure that
     * makes people turn notifications off.
     *
     * Null for notifications no producer generated (family invites, system).
     */
    dedupeKey: text('dedupe_key'),
    isRead: boolean('is_read').notNull().default(false),
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('notifications_user_id_idx').on(table.userId),
    index('notifications_family_id_idx').on(table.familyId),
    index('notifications_user_id_is_read_idx').on(table.userId, table.isRead),
    index('notifications_user_id_created_at_idx').on(table.userId, table.createdAt),
    /**
     * Partial, not plain: only unread rows are constrained, so marking an alert
     * read releases its key and the next run may alert again while the condition
     * still holds. A plain unique index would silence it permanently after one
     * read. Nulls are exempt, so keyless notifications can repeat freely.
     */
    uniqueIndex('notifications_dedupe_key_unread_idx')
      .on(table.dedupeKey)
      .where(sql`${table.dedupeKey} IS NOT NULL AND ${table.isRead} = false`),
  ]
);

export type Notification = typeof notifications.$inferSelect;
export type NewNotification = typeof notifications.$inferInsert;
export type NotificationType = (typeof notificationTypeEnum.enumValues)[number];
