import { and, eq, gte, lte } from 'drizzle-orm';

import { readableFamilyIds, readableScope } from '@/lib/api/queries';
import { db } from '@/lib/db';
import { categories, transactions } from '@/lib/db/schema';

import { toMinor } from './money';
import { classifyObligation, nonEmpty } from './obligations';
import { auditLeaks, type ChargeObservation, type LeakAudit } from './subscriptions';

/**
 * Runs the subscription audit against the user's real transactions.
 *
 * The grouping key is the description, normalised: lowercased, punctuation and
 * trailing reference numbers stripped. That is crude and it is the only signal
 * available, because the schema has no merchant column. It works for the case that
 * matters - "NETFLIX.COM 4471" and "netflix.com 8892" are the same subscription -
 * and fails for the case that does not - two shops both called "Store".
 *
 * A charge with no description is dropped rather than grouped under a shared empty
 * key, because that would put every unnamed transaction into one bucket and call the
 * result a subscription.
 */

/**
 * Normalises a description into a merchant key.
 *
 * Strips a trailing run of digits, which is where card processors put a reference,
 * and collapses whitespace and punctuation. Keeps words: "netflix" survives, and the
 * reference does not.
 */
export const merchantKey = (description: string | null): string | null => {
  if (!description) return null;

  const cleaned = description
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+\d{2,}$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned.length >= 3 ? cleaned : null;
};

/** How far back the audit looks. Two hundred days covers six monthly cycles. */
const AUDIT_WINDOW_DAYS = 200;

export const loadLeakAudit = async (userId: string, today: string): Promise<LeakAudit> => {
  const familyIds = await readableFamilyIds(userId);

  const windowStart = new Date(`${today}T00:00:00Z`);
  windowStart.setUTCDate(windowStart.getUTCDate() - AUDIT_WINDOW_DAYS);

  const rows = await db
    .select({
      description: transactions.description,
      notes: transactions.notes,
      amount: transactions.amount,
      currency: transactions.currency,
      date: transactions.transactionDate,
      categoryName: categories.name,
    })
    .from(transactions)
    .leftJoin(categories, eq(transactions.categoryId, categories.id))
    .where(
      and(
        eq(transactions.type, 'expense'),
        eq(transactions.status, 'completed'),
        gte(transactions.transactionDate, windowStart.toISOString().slice(0, 10)),
        lte(transactions.transactionDate, today),
        readableScope(transactions.userId, transactions.familyId, userId, familyIds)
      )
    );

  const observations: ChargeObservation[] = [];

  for (const row of rows) {
    const key = merchantKey(row.description);
    if (!key) continue;

    observations.push({
      key,
      name: nonEmpty(row.description) ?? nonEmpty(row.notes) ?? key,
      amount: toMinor(row.amount),
      currency: row.currency,
      date: row.date,
      categoryName: row.categoryName,
      /**
       * The same classifier the calendar uses, so a charge the calendar treats as
       * rent is never flagged as a leak here. Two classifiers would eventually
       * disagree and the disagreement would show up as the app calling somebody's
       * rent a waste of money.
       */
      kind: classifyObligation({ categoryName: row.categoryName, notes: row.notes }),
    });
  }

  return auditLeaks({ observations, today, windowDays: AUDIT_WINDOW_DAYS });
};
