import { type db } from '@/lib/db';

/**
 * The transaction handle handed to `db.transaction(async (tx) => ...)`.
 *
 * Derived from the app's real client rather than `PostgresJsDatabase` directly,
 * so the schema generic (and therefore `tx.query.transactions.findFirst`) is
 * preserved. Shared helpers accept this so they can run inside the caller's
 * transaction instead of opening their own, which would break atomicity and
 * deadlock on the same rows.
 */
export type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Either the root Drizzle client or an open transaction. */
export type DbExecutor = DbTransaction;
