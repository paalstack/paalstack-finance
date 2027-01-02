import { index, integer, jsonb, pgEnum, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { accounts } from './accounts';
import { families } from './families';
import { profiles } from './profiles';

/**
 * A statement the user uploaded and the rows that came out of it.
 *
 * The batch is a real table rather than a transient parse because importing a
 * statement is the one write path where the user cannot see what they are
 * about to create. A CSV with 180 rows and a wrong column mapping produces 180
 * wrong transactions, and the only defence is being able to look at the batch
 * afterwards and undo it. `undone_at` is what makes undo a state change rather
 * than a hard delete: the rows are still there to prove what happened.
 */
export const statementBatchStatusEnum = pgEnum('statement_batch_status', [
  'preview',
  'committed',
  'undone',
  'failed',
]);

export const statementBatches = pgTable(
  'statement_batches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    familyId: uuid('family_id').references(() => families.id, { onDelete: 'set null' }),
    accountId: uuid('account_id').references(() => accounts.id, { onDelete: 'set null' }),

    fileName: text('file_name').notNull(),
    /** `csv` or `pdf`. Recorded because the parsers fail in different ways. */
    fileType: text('file_type').notNull(),
    status: statementBatchStatusEnum('status').notNull().default('preview'),

    /** Rows the parser found, and how many it wrote. A gap is the user's to review. */
    parsedCount: integer('parsed_count').notNull().default(0),
    importedCount: integer('imported_count').notNull().default(0),
    duplicateCount: integer('duplicate_count').notNull().default(0),
    skippedCount: integer('skipped_count').notNull().default(0),

    /**
     * What the parser could not decide, in the open.
     *
     * A statement that yields 170 clean rows and 10 ambiguous ones is a success
     * with a caveat, and the caveat has to be readable. Held as JSON rather than
     * a table because it is a report, not data anything queries.
     */
    report: jsonb('report'),

    committedAt: timestamp('committed_at', { withTimezone: true }),
    undoneAt: timestamp('undone_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('statement_batches_user_id_idx').on(table.userId),
    index('statement_batches_account_id_idx').on(table.accountId),
    index('statement_batches_user_id_created_at_idx').on(table.userId, table.createdAt),
  ]
);

export type StatementBatch = typeof statementBatches.$inferSelect;
export type NewStatementBatch = typeof statementBatches.$inferInsert;
export type StatementBatchStatus = (typeof statementBatchStatusEnum.enumValues)[number];
