import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

import { mcpTokens } from './mcp-tokens';
import { profiles } from './profiles';

/**
 * What an MCP client actually did.
 *
 * `mcp_tokens.last_used_at` answers "when", which is not enough to trust a
 * credential held by something that is not the user. This table answers who,
 * what, with which arguments, and what came back.
 *
 * Two rules shape it:
 *
 *   1. **Every write is recorded, and every failure of any tool.** A read that
 *      succeeds is not recorded: at 300 reads a minute the table would be a
 *      request log, and the question an audit answers is "what changed" and
 *      "what was refused", not "what was looked at". A refused read is a scope
 *      probe and belongs here.
 *   2. **It is written after the fact and never blocks the call.** An audit
 *      insert that failed a successful transaction would turn a working ledger
 *      into an outage. `recordMcpCall` swallows its own errors and logs them.
 *
 * The row deliberately holds no credential. `args` is redacted before it is
 * stored, so a future tool taking a token or a password cannot leak one into a
 * table the user reads through the settings screen.
 */
export const mcpAuditLog = pgTable(
  'mcp_audit_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    /**
     * The token that made the call.
     *
     * Nullable and `set null` rather than cascade: deleting a token must not
     * erase the record of what it did. A revoked token keeps its row anyway, so
     * in practice this stays populated.
     */
    tokenId: uuid('token_id').references(() => mcpTokens.id, { onDelete: 'set null' }),
    /** MCP tool name, e.g. `add_transaction`. */
    tool: text('tool').notNull(),
    /** True when the tool can change the ledger. Drives the retention question. */
    mutating: boolean('mutating').notNull(),
    /** `success` when the tool returned, `error` when it threw. */
    outcome: text('outcome').notNull(),
    /** `FinanceError.code` when known, so a report can group by cause. */
    errorCode: text('error_code'),
    /** The message the client saw, truncated at write time. */
    errorMessage: text('error_message'),
    /** Wall clock for the tool call, so a slow query is visible after the fact. */
    durationMs: integer('duration_ms').notNull(),
    /** Redacted tool input. */
    args: jsonb('args'),
    /** Redacted tool output, carrying the ids a user needs to find the row. */
    result: jsonb('result'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // The settings screen reads one user's rows newest first.
    index('mcp_audit_log_user_created_idx').on(table.userId, table.createdAt),
    // "What did this token do" is the revocation question.
    index('mcp_audit_log_token_created_idx').on(table.tokenId, table.createdAt),
    // "Show me only the writes" is the common filter.
    index('mcp_audit_log_user_mutating_idx').on(table.userId, table.mutating, table.createdAt),
    check('mcp_audit_log_outcome_known', sql`${table.outcome} in ('success', 'error')`),
    check('mcp_audit_log_duration_non_negative', sql`${table.durationMs} >= 0`),
  ]
);

export type McpAuditEntry = typeof mcpAuditLog.$inferSelect;
export type NewMcpAuditEntry = typeof mcpAuditLog.$inferInsert;
export type McpAuditOutcome = 'success' | 'error';
