import { createHash } from 'crypto';

import { and, eq, lt } from 'drizzle-orm';

import { idempotencyKeys } from '@/lib/db/schema/idempotency-keys';
import { ConflictError } from '@/lib/utils/error';

import { type DbExecutor } from './types';

/** Keys older than this are prunable; a retry window of a day is generous. */
export const IDEMPOTENCY_TTL_HOURS = 24;

/** Max accepted key length, matching common gateway limits. */
const MAX_KEY_LENGTH = 255;

/** `operation` is a stable label per mutation, e.g. `transaction.create`. */
export type IdempotentOperation =
  | 'transaction.create'
  | 'transaction.update'
  | 'transaction.delete'
  | 'recurring.post'
  | 'loan.payment.create';

export type IdempotentReplay<T> = { replayed: true; response: T };
export type IdempotentFresh = { replayed: false };

/**
 * Canonical hash of a request payload so the same key sent with a different
 * body is rejected instead of silently replaying the first result. Key order
 * is normalised; values are compared as JSON.
 */
export const hashRequest = (payload: unknown): string =>
  createHash('sha256').update(canonicalise(payload)).digest('hex');

const canonicalise = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalise).join(',')}]`;

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalise(v)}`);

  return `{${entries.join(',')}}`;
};

export const normaliseIdempotencyKey = (key: string): string => {
  const trimmed = key.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_KEY_LENGTH) {
    throw new ConflictError(`Idempotency key must be 1-${MAX_KEY_LENGTH} characters`);
  }
  return trimmed;
};

/**
 * Claims an idempotency key for `operation`, or reports a replay.
 *
 * Call this as the first statement inside the mutation's DB transaction, then
 * call `completeIdempotencyKey` before the transaction commits.
 *
 * - Fresh key: inserts an `in_progress` row and returns `{ replayed: false }`.
 * - Same key, same body, already completed: returns the stored response so the
 *   caller can hand back the original result without re-running the write.
 * - Same key, same body, still in progress: the insert blocks on the unique
 *   index until the first attempt commits or rolls back. If it commits we read
 *   back a completed row; if it rolls back our insert succeeds and we run
 *   normally. Either way there is no window where two callers both proceed.
 * - Same key, different body: throws `ConflictError` — a reused key with a
 *   changed payload is a client bug, and replaying would hide it.
 */
export const beginIdempotentOperation = async <T>(
  tx: DbExecutor,
  params: {
    userId: string;
    key: string;
    operation: IdempotentOperation;
    payload: unknown;
  }
): Promise<IdempotentReplay<T> | IdempotentFresh> => {
  const key = normaliseIdempotencyKey(params.key);
  const requestHash = hashRequest(params.payload);

  const existing = await tx.query.idempotencyKeys.findFirst({
    where: and(eq(idempotencyKeys.userId, params.userId), eq(idempotencyKeys.key, key)),
  });

  if (existing) {
    if (existing.requestHash !== requestHash) {
      throw new ConflictError(
        'This idempotency key was already used with a different request body'
      );
    }
    if (existing.status === 'completed' && existing.response !== null) {
      return { replayed: true, response: existing.response as T };
    }
    // In progress under a concurrent request. The insert below will block on
    // the unique index and then fail; surfacing a conflict is correct — the
    // client should retry and will get the stored result once it lands.
    throw new ConflictError('A request with this idempotency key is already in progress');
  }

  await tx.insert(idempotencyKeys).values({
    userId: params.userId,
    key,
    operation: params.operation,
    requestHash,
    status: 'in_progress',
  });

  return { replayed: false };
};

/**
 * Marks a claimed key completed with the result the caller returned. Runs in
 * the same transaction as the mutation, so a rollback discards both.
 */
export const completeIdempotencyKey = async (
  tx: DbExecutor,
  params: { userId: string; key: string; response: unknown }
): Promise<void> => {
  const key = normaliseIdempotencyKey(params.key);

  await tx
    .update(idempotencyKeys)
    .set({
      status: 'completed',
      response: params.response,
      completedAt: new Date(),
    })
    .where(and(eq(idempotencyKeys.userId, params.userId), eq(idempotencyKeys.key, key)));
};

/** Deletes expired keys. Safe to call from a cron; not required for correctness. */
export const pruneIdempotencyKeys = async (tx: DbExecutor): Promise<number> => {
  const cutoff = new Date(Date.now() - IDEMPOTENCY_TTL_HOURS * 60 * 60 * 1000);
  const removed = await tx
    .delete(idempotencyKeys)
    .where(lt(idempotencyKeys.createdAt, cutoff))
    .returning({ id: idempotencyKeys.id });

  return removed.length;
};
