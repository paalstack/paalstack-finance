import { index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

import { profiles } from './profiles';

/**
 * Replay log for money-moving mutations. A client (web, mobile, or an MCP
 * tool call) sends an idempotency token; a retry with the same token returns
 * the original result instead of inserting a second transaction and shifting
 * a balance twice.
 *
 * Rows are written and completed inside the same DB transaction as the
 * mutation they guard, so a rolled-back request leaves no key behind and the
 * retry runs cleanly. A concurrent duplicate blocks on the unique index until
 * the first attempt commits, then reads back the stored result.
 */
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    /** Client-supplied token, scoped per user. */
    key: text('key').notNull(),
    /** Logical operation the token was first used for, e.g. `transaction.create`. */
    operation: text('operation').notNull(),
    /** sha256 of the canonicalised request body — detects key reuse with a different payload. */
    requestHash: text('request_hash').notNull(),
    status: text('status').notNull().default('in_progress'),
    /** Stored result reference (`{ id }`) for replays; never the full row. */
    response: jsonb('response'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('idempotency_keys_user_id_key_idx').on(table.userId, table.key),
    index('idempotency_keys_created_at_idx').on(table.createdAt),
    index('idempotency_keys_user_id_operation_idx').on(table.userId, table.operation),
  ]
);

export type IdempotencyKey = typeof idempotencyKeys.$inferSelect;
export type NewIdempotencyKey = typeof idempotencyKeys.$inferInsert;
export type IdempotencyStatus = 'in_progress' | 'completed';
