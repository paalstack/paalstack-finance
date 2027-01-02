import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { families } from './families';
import { profiles } from './profiles';

/**
 * The weekly verdict, stored so it can be delivered and read again.
 *
 * Not computed on page load. Three reasons, and each one is a defect the naive
 * version has:
 *
 *   1. **It must arrive without being asked.** The whole point is a message on
 *      Monday morning, and a page that renders it on visit is a page nobody
 *      opens.
 *   2. **The numbers it explains must be the numbers it was given.** If the
 *      sentence is generated at read time and the ledger has moved since, the
 *      text and the card beside it disagree, and the user trusts neither.
 *   3. **It is the one AI call per user per week.** Caching is a cost control,
 *      not an optimisation.
 *
 * `facts` is the deterministic snapshot the model was handed. Storing it is what
 * lets the app prove the model was not asked to invent anything: every number in
 * `body` has to appear in `facts`.
 */
export const weeklyVerdicts = pgTable(
  'weekly_verdicts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    familyId: uuid('family_id').references(() => families.id, { onDelete: 'set null' }),

    /** Monday of the week the verdict covers, `YYYY-MM-DD`. */
    weekStart: text('week_start').notNull(),
    language: text('language').notNull().default('en'),

    headline: text('headline').notNull(),
    body: text('body').notNull(),
    /** The single action the model chose from the ones the ledger offered it. */
    nextAction: text('next_action'),

    /** `ok`, `watch` or `risk`. Drives the card colour and the notification priority. */
    severity: text('severity').notNull().default('ok'),

    /** The exact numbers the model was given. Never derived from its output. */
    facts: jsonb('facts'),

    model: text('model'),
    /** Null when the deterministic text was used because no provider was configured. */
    generatedBy: text('generated_by').notNull().default('deterministic'),

    deliveredInApp: timestamp('delivered_in_app', { withTimezone: true }),
    deliveredEmail: timestamp('delivered_email', { withTimezone: true }),
    deliveredPush: timestamp('delivered_push', { withTimezone: true }),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('weekly_verdicts_user_id_idx').on(table.userId),
    index('weekly_verdicts_user_id_week_start_idx').on(table.userId, table.weekStart),
    /**
     * One verdict per user per week per language.
     *
     * The generator runs from a cron that may overlap with itself, and a second
     * verdict for the same week would be a second AI call and two cards saying
     * different things. The unique index is the guarantee; the generator's own
     * check is the fast path.
     */
    uniqueIndex('weekly_verdicts_user_id_week_start_language_idx').on(
      table.userId,
      table.weekStart,
      table.language
    ),
  ]
);

export type WeeklyVerdict = typeof weeklyVerdicts.$inferSelect;
export type NewWeeklyVerdict = typeof weeklyVerdicts.$inferInsert;
export type VerdictSeverity = 'ok' | 'watch' | 'risk';

/**
 * A browser push subscription for one device.
 *
 * One row per (user, endpoint). The endpoint is the browser's own URL for the
 * device and is the only stable identifier it gives us, so it is the uniqueness
 * key; a user with a phone and a laptop has two rows, and revoking one must not
 * silence the other.
 *
 * Dead endpoints are a fact of life for web push: a device that was reset
 * returns 404 or 410 on send. `failureCount` is here so the sender can stop
 * retrying a row that will never work instead of burning every run on it.
 */
export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),

    /** The push service URL, which is the device's identity. */
    endpoint: text('endpoint').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),

    userAgent: text('user_agent'),
    failureCount: integer('failure_count').notNull().default(0),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    /** Set when the push service says the subscription is gone. */
    expiredAt: timestamp('expired_at', { withTimezone: true }),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('push_subscriptions_user_id_idx').on(table.userId),
    uniqueIndex('push_subscriptions_endpoint_idx')
      .on(table.endpoint)
      .where(sql`${table.expiredAt} IS NULL`),
  ]
);

export type PushSubscription = typeof pushSubscriptions.$inferSelect;
export type NewPushSubscription = typeof pushSubscriptions.$inferInsert;
