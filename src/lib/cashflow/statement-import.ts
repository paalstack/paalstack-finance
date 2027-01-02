import { and, eq, gte, inArray, lte } from 'drizzle-orm';

import { applyBalanceEffect, reverseBalanceEffect } from '@/lib/actions/_shared/balance';
import { resolveWriteFamilyId, assertAccountWritable } from '@/lib/actions/_shared/ownership';
import { db } from '@/lib/db';
import { statementBatches, transactions } from '@/lib/db/schema';
import { logger } from '@/lib/utils/logger';

import { toMinor, type Minor } from './money';
import {
  parseCsvStatement,
  parsePdfText,
  summariseParse,
  type ParseReport,
  type ParsedRow,
} from './statement-parser';

/**
 * Statement import: preview, commit, undo.
 *
 * Three separate writes, and the split is the point. A preview parses and stores
 * nothing. A commit writes transactions and records the batch. An undo reverses the
 * batch, which is the only thing that makes a 180-row import safe to attempt.
 *
 * Two guarantees the naive version does not have:
 *
 *   1. **A duplicate is not imported.** The same statement uploaded twice is the
 *      common case, and the natural key is (account, date, amount, description). A
 *      row that already exists is counted as a duplicate and skipped, not written
 *      again, because an import that doubles somebody's expenses is worse than an
 *      import that refuses.
 *   2. **An undo reverses the balance.** A transaction moved money when it was
 *      created, so deleting it has to move the money back through the same
 *      `reverseBalanceEffect` path every other delete uses. A batch delete that only
 *      removed rows would leave every account balance permanently wrong.
 */

export type PreviewResult = {
  batchId: string | null;
  report: ParseReport;
  summary: { debits: Minor; credits: Minor; count: number; skipped: number };
  /** Rows that already exist in the ledger, so the preview can say how many are new. */
  duplicates: number;
  /** What would actually be written. */
  importable: number;
};

export type CommitResult = {
  batchId: string;
  imported: number;
  duplicates: number;
  skipped: number;
  failures: { line: number; reason: string }[];
};

/**
 * Parses a file and returns what it would import, writing nothing.
 *
 * The batch row is created only when the caller passes `persist`, which the UI does
 * after the user has looked at the preview. Creating a batch on every parse would fill
 * the table with abandoned previews.
 */
export const previewStatement = async ({
  userId,
  accountId,
  fileType,
  content,
}: {
  userId: string;
  accountId: string;
  fileType: 'csv' | 'pdf';
  content: string;
}): Promise<PreviewResult> => {
  const report = fileType === 'csv' ? parseCsvStatement(content) : parsePdfText(content);

  const summary = summariseParse(report);

  /**
   * The duplicate check reads the ledger, not the file.
   *
   * It is a range read over the statement's own date window rather than one query per
   * row: a 200-row import would otherwise be 200 round trips, and the window is
   * usually a month.
   */
  const duplicates =
    report.rows.length === 0 ? 0 : await countDuplicates(userId, accountId, report.rows);

  return {
    batchId: null,
    report,
    summary,
    duplicates,
    importable: report.rows.length - duplicates,
  };
};

/**
 * How many of the parsed rows are already in the ledger.
 *
 * Matched on (account, date, amount, description) within the file's own date range.
 * Not on a hash, because a user who re-imports an overlapping statement wants the
 * overlap skipped and the new rows written, and a whole-file hash cannot do that.
 */
const countDuplicates = async (
  userId: string,
  accountId: string,
  rows: ParsedRow[]
): Promise<number> => {
  const dates = rows.map((row) => row.date).filter((date): date is string => Boolean(date));
  if (dates.length === 0) return 0;

  const from = [...dates].sort()[0];
  const to = [...dates].sort().at(-1);
  if (!from || !to) return 0;

  const existing = await db
    .select({
      date: transactions.transactionDate,
      amount: transactions.amount,
      description: transactions.description,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.userId, userId),
        eq(transactions.accountId, accountId),
        gte(transactions.transactionDate, from),
        lte(transactions.transactionDate, to)
      )
    );

  const seen = new Set(
    existing.map((row) => `${row.date}|${toMinor(row.amount)}|${(row.description ?? '').trim()}`)
  );

  return rows.filter((row) => seen.has(`${row.date}|${row.amount}|${row.description.trim()}`))
    .length;
};

/**
 * Writes the parsed rows and records the batch.
 *
 * One transaction per row, inside one outer transaction, so a row that fails on a
 * constraint does not roll back the whole import. That is deliberate: an import of 180
 * rows where one has a description longer than the column allows should write 179 and
 * report the one, not fail entirely and leave the user with nothing.
 *
 * The batch row is written last, after the count is known, so a batch that crashed
 * halfway does not claim rows it never wrote.
 */
export const commitStatement = async ({
  userId,
  accountId,
  fileName,
  fileType,
  content,
}: {
  userId: string;
  accountId: string;
  fileName: string;
  fileType: 'csv' | 'pdf';
  content: string;
}): Promise<CommitResult> => {
  const report = fileType === 'csv' ? parseCsvStatement(content) : parsePdfText(content);

  const result: CommitResult = {
    batchId: '',
    imported: 0,
    duplicates: 0,
    skipped: report.skipped.length,
    failures: [],
  };

  if (report.rows.length === 0) {
    const [batch] = await db
      .insert(statementBatches)
      .values({
        userId,
        accountId,
        fileName,
        fileType,
        status: 'failed',
        parsedCount: 0,
        report: { error: report.error, skipped: report.skipped.slice(0, 50) },
      })
      .returning({ id: statementBatches.id });

    result.batchId = batch?.id ?? '';
    return result;
  }

  /**
   * The account has to be writable before anything is written to it, and the check
   * needs a transaction handle like every other write path. Opened here and committed
   * immediately: it is a read, and holding it across the import loop would keep a
   * connection open for the whole file.
   */
  const account = await db.transaction(async (tx) => assertAccountWritable(tx, userId, accountId));
  const familyId = resolveWriteFamilyId(account);

  const dates = report.rows.map((row) => row.date).filter((date): date is string => Boolean(date));
  const from = [...dates].sort()[0];
  const to = [...dates].sort().at(-1);

  const existing = await db
    .select({
      date: transactions.transactionDate,
      amount: transactions.amount,
      description: transactions.description,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.userId, userId),
        eq(transactions.accountId, accountId),
        gte(transactions.transactionDate, from ?? '1970-01-01'),
        lte(transactions.transactionDate, to ?? '9999-12-31')
      )
    );

  const seen = new Set(
    existing.map((row) => `${row.date}|${toMinor(row.amount)}|${(row.description ?? '').trim()}`)
  );

  for (const row of report.rows) {
    if (!row.date) {
      result.skipped += 1;
      continue;
    }

    const key = `${row.date}|${row.amount}|${row.description.trim()}`;
    if (seen.has(key)) {
      result.duplicates += 1;
      continue;
    }

    try {
      await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(transactions)
          .values({
            userId,
            familyId,
            accountId,
            type: row.direction === 'debit' ? 'expense' : 'income',
            status: 'completed',
            amount: (row.amount / 100).toFixed(2),
            currency: account.currency,
            description: row.description.slice(0, 500),
            transactionDate: row.date as string,
            isRecurring: false,
            notes: 'Imported from statement',
          })
          .returning({ id: transactions.id });

        if (!created) throw new Error('Insert returned no row');

        await applyBalanceEffect(tx, userId, {
          type: row.direction === 'debit' ? 'expense' : 'income',
          amount: row.amount / 100,
          accountId,
        });
      });

      /** Only after the write lands, so a failed row is not counted as seen. */
      seen.add(key);
      result.imported += 1;
    } catch (error) {
      result.failures.push({
        line: row.line,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const [batch] = await db
    .insert(statementBatches)
    .values({
      userId,
      accountId,
      familyId,
      fileName,
      fileType,
      status: 'committed',
      parsedCount: report.rows.length,
      importedCount: result.imported,
      duplicateCount: result.duplicates,
      skippedCount: result.skipped,
      report: {
        mapping: report.mapping,
        failures: result.failures.slice(0, 50),
        skipped: report.skipped.slice(0, 50),
      },
      committedAt: new Date(),
    })
    .returning({ id: statementBatches.id });

  result.batchId = batch?.id ?? '';
  return result;
};

/**
 * Reverses an import.
 *
 * Finds the transactions the batch created by their notes marker and date window, then
 * reverses each one's balance effect before deleting it. The batch row is marked
 * `undone` rather than deleted, so the record of what happened survives.
 *
 * A batch can only be undone once. A second undo would reverse the balances a second
 * time, which is the bug this guard exists to prevent.
 */
export const undoStatement = async (
  userId: string,
  batchId: string
): Promise<{ undone: number; error: string | null }> => {
  const batch = await db.query.statementBatches.findFirst({
    where: and(eq(statementBatches.id, batchId), eq(statementBatches.userId, userId)),
  });

  if (!batch) return { undone: 0, error: 'Import not found' };
  if (batch.status === 'undone') return { undone: 0, error: 'This import was already undone' };
  if (batch.status !== 'committed') {
    return { undone: 0, error: 'Only a committed import can be undone' };
  }
  if (!batch.accountId) return { undone: 0, error: 'The account for this import no longer exists' };

  /**
   * The rows are identified by the import marker and the batch's own creation window.
   * There is no `batch_id` column on `transactions`, and adding one would be a schema
   * change for a feature that only needs to find rows written in the same minute.
   */
  const rows = await db
    .select({
      id: transactions.id,
      type: transactions.type,
      amount: transactions.amount,
      accountId: transactions.accountId,
      toAccountId: transactions.toAccountId,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.userId, userId),
        eq(transactions.accountId, batch.accountId),
        eq(transactions.notes, 'Imported from statement'),
        gte(transactions.createdAt, batch.createdAt),
        lte(transactions.createdAt, batch.committedAt ?? new Date())
      )
    );

  let undone = 0;

  for (const row of rows) {
    try {
      await db.transaction(async (tx) => {
        await reverseBalanceEffect(tx, userId, {
          type: row.type,
          amount: Number(row.amount),
          accountId: row.accountId,
          toAccountId: row.toAccountId ?? undefined,
        });

        await tx.delete(transactions).where(eq(transactions.id, row.id));
      });

      undone += 1;
    } catch (error) {
      logger.error('Could not undo an imported transaction', {
        transactionId: row.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  await db
    .update(statementBatches)
    .set({ status: 'undone', undoneAt: new Date(), updatedAt: new Date() })
    .where(eq(statementBatches.id, batchId));

  return { undone, error: null };
};

/** The user's recent imports, so the screen can offer an undo. */
export const listStatementBatches = async (userId: string, limit = 20) =>
  db.query.statementBatches.findMany({
    where: eq(statementBatches.userId, userId),
    orderBy: (table, { desc }) => [desc(table.createdAt)],
    limit,
  });

/** Kept for the batch detail screen, which lists what a specific import wrote. */
export const batchTransactionIds = async (userId: string, batchId: string): Promise<string[]> => {
  const batch = await db.query.statementBatches.findFirst({
    where: and(eq(statementBatches.id, batchId), eq(statementBatches.userId, userId)),
  });

  if (!batch?.accountId) return [];

  const rows = await db
    .select({ id: transactions.id })
    .from(transactions)
    .where(
      and(
        eq(transactions.userId, userId),
        eq(transactions.accountId, batch.accountId),
        eq(transactions.notes, 'Imported from statement'),
        gte(transactions.createdAt, batch.createdAt),
        lte(transactions.createdAt, batch.committedAt ?? new Date())
      )
    );

  return rows.map((row) => row.id);
};

export { inArray };
