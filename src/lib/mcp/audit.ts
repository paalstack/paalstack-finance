import { and, count, desc, eq, lt } from 'drizzle-orm';

import { db } from '@/lib/db';
import { mcpAuditLog } from '@/lib/db/schema/mcp-audit';
import { FinanceError } from '@/lib/utils/error';
import { logger } from '@/lib/utils/logger';

/**
 * The MCP audit trail.
 *
 * ## Why this exists
 *
 * `last_used_at` records that a token was used. It cannot answer the question a
 * user actually asks when they revoke one: *what did it do before I noticed?* An
 * assistant holding a write token can move a balance, and without a record the
 * only evidence of a bad write is a transaction the user has to find by reading
 * their own ledger and remembering it was not them.
 *
 * ## What is recorded
 *
 * | Call | Recorded |
 * | --- | --- |
 * | A write that succeeded | yes, with the arguments and the resulting ids |
 * | A write that failed | yes, with the error code and message |
 * | A read that failed | yes: a refused read is a scope probe |
 * | A read that succeeded | no |
 *
 * Successful reads are skipped on purpose. The read ceiling is 300 a minute, and
 * storing every one would make this table a request log with a retention problem,
 * while adding nothing to the two questions an audit exists to answer.
 *
 * ## Failure policy
 *
 * `recordMcpCall` never throws. An audit insert that failed a transaction that
 * had already committed would turn a working ledger into an outage, and the
 * ledger is the more important record. A failed audit write is logged at error
 * level, which is the honest report: the trail has a hole in it and somebody
 * should know.
 */

/** Keys whose values are never stored, at any depth. */
const REDACTED_KEY = /pass(word)?|secret|token|api[-_]?key|authorization|bearer|cookie|credential/i;

/** A value long enough to be a credential rather than a description. */
const REDACTED = '[redacted]';

/** How long a stored message may be. A stack trace is not an audit field. */
export const MAX_MESSAGE_LENGTH = 500;

/** How much of a stored payload is kept, as a guard against one huge row. */
const MAX_PAYLOAD_CHARS = 4_000;

/**
 * A tool name safe to store as a column value.
 *
 * Tool names come from our own registry, so this is belt and braces: it stops a
 * name that somehow arrived from the wire from being written as something that
 * reads like a different tool.
 */
export const normaliseToolName = (name: string): string =>
  name
    .trim()
    .slice(0, 80)
    .replace(/[^\w.:-]/g, '_') || 'unknown';

/**
 * Strips credentials from a value before it is stored.
 *
 * Redaction is by **key**, not by value shape. A regex hunting for `pfm_` would
 * miss the next credential format, and it would still need to guess at every
 * other secret. The rule that survives a new secret type is: if the field is
 * named like a secret, do not keep it.
 *
 * Depth-limited rather than unbounded: a tool input is a flat object of scalars
 * today, and a cyclic structure or a pathological nesting would otherwise hang
 * the request that is trying to record it.
 */
export const redact = (value: unknown, depth = 0): unknown => {
  if (depth > 6) return '[truncated]';
  if (value === null || value === undefined) return null;

  if (Array.isArray(value)) {
    // Bounded: an audit row is a summary, not a copy of the response.
    return value.slice(0, 50).map((item) => redact(item, depth + 1));
  }

  if (value instanceof Date) return value.toISOString();

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] = REDACTED_KEY.test(key) ? REDACTED : redact(inner, depth + 1);
    }
    return out;
  }

  if (typeof value === 'string' && value.length > MAX_PAYLOAD_CHARS) {
    return `${value.slice(0, MAX_PAYLOAD_CHARS)}…`;
  }

  return value;
};

/** Trims an error message to something a row can hold. */
const truncateMessage = (message: string): string =>
  message.length > MAX_MESSAGE_LENGTH ? `${message.slice(0, MAX_MESSAGE_LENGTH)}…` : message;

export type RecordMcpCallInput = {
  userId: string;
  tokenId: string | null;
  tool: string;
  mutating: boolean;
  outcome: 'success' | 'error';
  durationMs: number;
  /** The tool's input, already parsed. Redacted before storage. */
  args?: unknown;
  /** The tool's return value on success. Redacted before storage. */
  result?: unknown;
  /** The thrown error on failure. */
  error?: unknown;
};

/**
 * Pulls the parts of an error worth storing.
 *
 * `FinanceError` carries a stable `code`, which is what a report groups by. An
 * arbitrary throw has only a message, and its class name is the closest thing to
 * a code, so that is what gets stored.
 */
export const describeError = (error: unknown): { code: string; message: string } => {
  if (error instanceof FinanceError) {
    return { code: error.code, message: truncateMessage(error.message) };
  }

  if (error instanceof Error) {
    return {
      code: error.name || 'Error',
      message: truncateMessage(error.message),
    };
  }

  return { code: 'Unknown', message: truncateMessage(String(error)) };
};

/**
 * Whether a call belongs in the table.
 *
 * Exported because it is the policy, and the policy is what a test should pin.
 * A successful read is the one case that is dropped.
 */
export const shouldRecord = ({
  mutating,
  outcome,
}: {
  mutating: boolean;
  outcome: 'success' | 'error';
}): boolean => mutating || outcome === 'error';

/** Writes one audit row. Never throws. */
export const recordMcpCall = async (input: RecordMcpCallInput): Promise<void> => {
  if (!shouldRecord(input)) return;

  const failure = input.error === undefined ? null : describeError(input.error);

  try {
    await db.insert(mcpAuditLog).values({
      userId: input.userId,
      tokenId: input.tokenId,
      tool: normaliseToolName(input.tool),
      mutating: input.mutating,
      outcome: input.outcome,
      errorCode: failure?.code ?? null,
      errorMessage: failure?.message ?? null,
      // A negative duration would be a clock problem, and the column refuses it.
      durationMs: Math.max(0, Math.round(input.durationMs)),
      args: input.args === undefined ? null : redact(input.args),
      result: input.result === undefined ? null : redact(input.result),
    });
  } catch (error) {
    logger.error('Could not write the MCP audit row', {
      tool: input.tool,
      outcome: input.outcome,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

/** What the settings screen shows. */
export type AuditSummary = {
  id: string;
  tokenId: string | null;
  tool: string;
  mutating: boolean;
  outcome: 'success' | 'error';
  errorCode: string | null;
  errorMessage: string | null;
  durationMs: number;
  args: unknown;
  result: unknown;
  createdAt: Date;
};

export const DEFAULT_AUDIT_PAGE = 25;
export const MAX_AUDIT_PAGE = 100;

/**
 * One user's audit rows, newest first.
 *
 * `before` is a keyset cursor on `created_at` rather than an offset: rows are
 * appended continuously, so an offset page would repeat or skip entries while the
 * user reads. `(createdAt, id)` would be strictly correct for ties; a timestamp
 * tie at millisecond resolution across two different tool calls is vanishingly
 * rare, and a stable order is what matters for reading, so `createdAt` alone is
 * the cursor and `id` breaks the tie in the sort.
 */
export const listAuditEntries = async ({
  userId,
  limit = DEFAULT_AUDIT_PAGE,
  before,
  mutatingOnly = false,
}: {
  userId: string;
  limit?: number;
  before?: Date;
  mutatingOnly?: boolean;
}): Promise<AuditSummary[]> => {
  const capped = Math.min(Math.max(1, Math.trunc(limit)), MAX_AUDIT_PAGE);

  const filters = [eq(mcpAuditLog.userId, userId)];
  if (before) filters.push(lt(mcpAuditLog.createdAt, before));
  if (mutatingOnly) filters.push(eq(mcpAuditLog.mutating, true));

  const rows = await db
    .select()
    .from(mcpAuditLog)
    .where(and(...filters))
    .orderBy(desc(mcpAuditLog.createdAt), desc(mcpAuditLog.id))
    .limit(capped);

  return rows.map((row) => ({
    id: row.id,
    tokenId: row.tokenId,
    tool: row.tool,
    mutating: row.mutating,
    outcome: row.outcome === 'error' ? 'error' : 'success',
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    durationMs: row.durationMs,
    args: row.args,
    result: row.result,
    createdAt: row.createdAt,
  }));
};

/** How many rows a user has, so the screen can say "showing 25 of 340". */
export const countAuditEntries = async (userId: string): Promise<number> => {
  const [row] = await db
    .select({ total: count() })
    .from(mcpAuditLog)
    .where(eq(mcpAuditLog.userId, userId));

  return Number(row?.total ?? 0);
};
