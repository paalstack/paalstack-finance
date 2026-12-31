import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { profiles } from './profiles';

/**
 * Long-lived credentials for external MCP clients.
 *
 * Why this exists at all: a connector, Claude Desktop or Cursor is configured
 * once and then used for months. A Supabase access token expires in an hour, so
 * the connector would be broken by the time the user next opened it. These
 * tokens are the credential a client can hold.
 *
 * The plaintext is never stored. `token_hash` is a SHA-256 of the token, so a
 * database dump does not yield usable credentials. SHA-256 rather than bcrypt on
 * purpose: the token is 256 bits of CSPRNG output, so there is no dictionary to
 * slow down, and bcrypt on every MCP request would add ~100ms to each tool call
 * to defend against an attack that cannot happen.
 *
 * `token_prefix` is the first few characters, stored for display only. It lets a
 * settings screen show `pfm_a3f9...` so a user can tell two tokens apart without
 * the server ever holding the plaintext again.
 *
 * Three columns carry security decisions rather than data:
 *
 *   - `scopes`: a token minted to answer questions must not be able to write to
 *     the ledger. `read` is the default so the common case never gets more power
 *     than it asked for, and the write tool checks for `write` before it runs.
 *   - `expires_at`: `not null`. An eternal credential to a finance ledger is the
 *     thing you regret in a year. Rotation is a re-mint, which costs a user
 *     thirty seconds.
 *   - `revoked_at`: soft revoke rather than delete, so "I revoked this on the
 *     3rd" is answerable after the fact. A revoked row still occupies its hash,
 *     which also means a revoked token cannot be silently re-minted to the same
 *     value.
 *
 * No INSERT policy in RLS (see the migration). A row is written only through the
 * server on the privileged Drizzle connection, after the minting rules have run.
 * An insert policy for `authenticated` would let any signed-in user bypass the
 * scope choice, the expiry and the name validation by writing the table directly
 * with their Supabase client.
 */
export const mcpTokens = pgTable(
  'mcp_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    /** Human label, so a user can tell "Claude Desktop" from "the other one". */
    name: text('name').notNull(),
    /**
     * Permission scopes this token carries. Subset of `{read, write}`.
     *
     * Constrained in the database rather than only in TypeScript: a typo in a
     * code path that inserts `['reed']` would otherwise produce a token that
     * silently passes no scope check at all, and the failure would look like
     * "the tool is broken" rather than "the token is malformed".
     */
    scopes: text('scopes')
      .array()
      .notNull()
      .default(sql`ARRAY['read']::text[]`),
    /** First characters of the token, for display. Never enough to reconstruct it. */
    tokenPrefix: text('token_prefix').notNull(),
    /** SHA-256 hex of the full token. Unique so a lookup is one index seek. */
    tokenHash: text('token_hash').notNull().unique(),
    /** Updated on use, so a stale token is visible in the settings list. */
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    /** Mandatory. No token is eternal. */
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('mcp_tokens_user_id_idx').on(table.userId),
    // `token_hash` already has a unique index from `.unique()`; a second one
    // would be a duplicate that costs writes and confuses the planner.
    check('mcp_tokens_scopes_known', sql`${table.scopes} <@ ARRAY['read', 'write']::text[]`),
    /**
     * `array_length` on an empty array returns NULL, and a CHECK that evaluates
     * to NULL **passes**. So the obvious `array_length(scopes, 1) >= 1` accepts
     * `ARRAY[]::text[]`, which is a token carrying no permission at all: every
     * scope check would fail closed, but the row would exist and look valid.
     * Verified against a real Postgres before the fix. `cardinality` returns 0
     * for an empty array instead of NULL, which is the property this needs.
     */
    check('mcp_tokens_scopes_not_empty', sql`cardinality(${table.scopes}) >= 1`),
    check('mcp_tokens_name_not_blank', sql`length(btrim(${table.name})) > 0`),
  ]
);

export type McpToken = typeof mcpTokens.$inferSelect;
export type NewMcpToken = typeof mcpTokens.$inferInsert;

/** The permission scopes a token can carry. */
export const MCP_TOKEN_SCOPES = ['read', 'write'] as const;
export type McpTokenScope = (typeof MCP_TOKEN_SCOPES)[number];
