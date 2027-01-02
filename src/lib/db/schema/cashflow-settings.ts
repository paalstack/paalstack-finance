import {
  boolean,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

import { families } from './families';
import { profiles } from './profiles';

/**
 * How one user wants the guardian to behave.
 *
 * One row per user, created lazily on first read rather than at signup: a
 * profile row is written by an auth callback that must not fail because a
 * second insert went wrong, and every column here has a default that is
 * correct for somebody who has never opened the settings screen.
 *
 * Money columns are `numeric(15,2)` like every other amount in the schema, and
 * are read through `toMinor` rather than as floats.
 */
export const cashflowSettings = pgTable(
  'cashflow_settings',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    familyId: uuid('family_id').references(() => families.id, { onDelete: 'set null' }),

    /**
     * Money the user does not want counted as spendable.
     *
     * This is the difference between a forecast that is useful and one that
     * says "you are fine" because it counted the last 2,000 rupees in the
     * account as available. Defaults to zero, which is honest: a buffer is a
     * choice, and inventing one for somebody is inventing a number.
     */
    safetyBuffer: numeric('safety_buffer', { precision: 15, scale: 2 }).notNull().default('0'),

    /**
     * Below this projected balance the app raises a warning rather than a risk.
     *
     * Distinct from the buffer. The buffer is money the user chose not to
     * spend; this is the line where a balance stops looking comfortable. Zero
     * means "warn me only when I would actually go negative".
     */
    lowBalanceThreshold: numeric('low_balance_threshold', { precision: 15, scale: 2 })
      .notNull()
      .default('0'),

    /**
     * The day of the month salary lands, 1-31.
     *
     * Nullable because the forecast can also learn it from a recurring income
     * row, and a guess written here at signup would be a number the user never
     * confirmed. When both exist, this wins: it is what they typed.
     */
    salaryDay: integer('salary_day'),

    /** How far ahead the balance forecast projects. 45 days covers a month plus a pay cycle. */
    forecastHorizonDays: integer('forecast_horizon_days').notNull().default(45),

    /**
     * Days before a debit to warn that it may bounce.
     *
     * The product promise is T-3 and T-1. Stored as one number so a user who
     * wants a week's notice can have it, and read as "alert when days-until is
     * in this set" rather than hard-coding two literals in three places.
     */
    bounceWarningDays: integer('bounce_warning_days').notNull().default(3),

    /** In-app notifications. Always on for bounce risk; this gates the rest. */
    notifyInApp: boolean('notify_in_app').notNull().default(true),
    notifyEmail: boolean('notify_email').notNull().default(true),
    notifyPush: boolean('notify_push').notNull().default(false),

    /** The weekly verdict is the retention feature; on by default, in English. */
    weeklyVerdictEnabled: boolean('weekly_verdict_enabled').notNull().default(true),

    /**
     * `en` or `ta`.
     *
     * A short code rather than a full BCP-47 tag because the model prompt only
     * needs to know which language to answer in, and the app has two. Storing
     * `ta-IN` would invite a per-region lookup this product does not do.
     */
    verdictLanguage: text('verdict_language').notNull().default('en'),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('cashflow_settings_family_id_idx').on(table.familyId),
    index('cashflow_settings_weekly_verdict_idx').on(table.weeklyVerdictEnabled),
  ]
);

export type CashflowSettings = typeof cashflowSettings.$inferSelect;
export type NewCashflowSettings = typeof cashflowSettings.$inferInsert;
