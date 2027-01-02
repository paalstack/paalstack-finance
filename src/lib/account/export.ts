import { and, eq, inArray } from 'drizzle-orm';

import { db } from '@/lib/db';
import {
  accounts,
  aiConversations,
  budgets,
  cashflowSettings,
  categories,
  families,
  familyActivityLog,
  familyMembers,
  loanPayments,
  loans,
  mcpTokens,
  notifications,
  profiles,
  recurringTransactions,
  statementBatches,
  subscriptions,
  transactions,
  weeklyVerdicts,
} from '@/lib/db/schema';
import { logger } from '@/lib/utils/logger';

/**
 * A complete copy of everything this app holds about one person.
 *
 * The product tells people "export/delete anytime" in its own pitch, and until this
 * module existed that was a promise the code did not keep. It is also a DPDP
 * requirement rather than a courtesy: a data principal has the right to a copy of
 * their data in a usable form, and an app that cannot produce one is non-compliant
 * regardless of how good its intentions are.
 *
 * Four decisions define the shape, and each one is a way the naive version is wrong:
 *
 *   1. **Money is exported as the decimal string the database holds, never a float.**
 *      The whole product works in exact minor units, and an export that turned
 *      `18500.00` into `18500.000000000001` would be a worse copy of the data than
 *      the database has. These are the raw `numeric` values, unmodified.
 *   2. **Secrets are excluded, and the exclusion is named.** An MCP token's
 *      `token_hash` is a credential; a family invite's `token` is a live join link.
 *      Exporting either would turn a data-portability feature into a way to
 *      exfiltrate working credentials, so both are omitted and the export says so
 *      rather than leaving a silent gap.
 *   3. **Other people's personal data is not included.** A family the user belongs to
 *      appears with its name and the user's own role. The other members' names and
 *      emails do not, because they are not the data subject. A portability request
 *      covers the requester's data, not their relatives'.
 *   4. **Internal machinery is not user data.** `rate_limits`, `idempotency_keys` and
 *      the MCP audit trail are operational records, not something the person entered
 *      or asked for. Excluded, and stated in `excluded` so the reader can see the
 *      boundary rather than guess at it.
 *
 * The export is bounded rather than unbounded. A user with a decade of transactions
 * should get all of them; a pathological row count should not produce a response that
 * times out and delivers nothing. `truncated` is set when the cap bites, so a partial
 * export is never mistaken for a complete one.
 */

export const EXPORT_VERSION = 1;

/** Per-table ceiling. Ten years of daily spending is under 4,000 rows. */
const MAX_ROWS_PER_TABLE = 100_000;

export type ExportSubject = {
  userId: string;
  email: string | null;
  fullName: string | null;
  currency: string;
  timezone: string;
  memberSince: string;
};

export type ExportFile = {
  exportVersion: number;
  app: 'PaalMoney';
  generatedAt: string;
  /** Why the file exists, in the file, so it is self-describing a year later. */
  note: string;
  subject: ExportSubject;
  counts: Record<string, number>;
  /** Present and true when a table hit the row cap. Never silently dropped. */
  truncated: string[];
  /** Named omissions, so the absence of a field is deliberate and visible. */
  excluded: { field: string; reason: string }[];
  data: Record<string, unknown>;
};

const EXCLUDED: ExportFile['excluded'] = [
  {
    field: 'mcp_tokens.token_hash',
    reason:
      'A hashed credential. Exporting it would let the file be used to authenticate, which is the opposite of a portability feature.',
  },
  {
    field: 'family_invites.token',
    reason: 'A live join link. Anyone holding it can enter the family.',
  },
  {
    field: 'rate_limits',
    reason: 'Per-user request counters. Operational, not entered or requested by the user.',
  },
  {
    field: 'idempotency_keys',
    reason: 'Request de-duplication records. Operational.',
  },
  {
    field: 'family_members (other people)',
    reason:
      'Names and emails of relatives. A portability request covers the requester, not third parties.',
  },
];

/**
 * How many rows a section of the export holds.
 *
 * A section is either a list (accounts, transactions) or a single object (the profile).
 * Written as a function rather than a nested ternary because the three cases - array,
 * object, null - read as one line of `?` otherwise, and a count that silently says 1 for
 * an empty object would make the file look fuller than it is.
 */
const countOf = (value: unknown): number => {
  if (Array.isArray(value)) return value.length;
  if (value === null || value === undefined) return 0;
  return 1;
};

const cap = <T>(rows: T[], table: string, truncated: string[]): T[] => {
  if (rows.length <= MAX_ROWS_PER_TABLE) return rows;
  truncated.push(table);
  return rows.slice(0, MAX_ROWS_PER_TABLE);
};

/**
 * Builds the export for one user.
 *
 * Returns null when there is no profile row, which the caller reports as 404 rather
 * than as an empty export: a file with no data in it looks like a successful export
 * of an empty account, and those are different answers.
 */
export const buildUserExport = async (userId: string): Promise<ExportFile | null> => {
  const [profile] = await db.select().from(profiles).where(eq(profiles.id, userId)).limit(1);

  if (!profile) return null;

  const truncated: string[] = [];

  /**
   * The user's own rows, plus the families they belong to.
   *
   * `readableFamilyIds` is not used here on purpose. An export is about the person,
   * so it includes the families they are an active member of and the rows they can
   * already see in the app, and nothing from a family they left.
   */
  const memberships = await db
    .select({
      familyId: familyMembers.familyId,
      role: familyMembers.role,
      status: familyMembers.status,
    })
    .from(familyMembers)
    .where(and(eq(familyMembers.userId, userId), eq(familyMembers.status, 'active')));

  const familyIds = memberships.map((row) => row.familyId);

  const [
    settingsRows,
    accountRows,
    categoryRows,
    transactionRows,
    budgetRows,
    recurringRows,
    loanRows,
    loanPaymentRows,
    statementRows,
    notificationRows,
    verdictRows,
    conversationRows,
    subscriptionRows,
    tokenRows,
    familyRows,
    activityRows,
  ] = await Promise.all([
    db.select().from(cashflowSettings).where(eq(cashflowSettings.userId, userId)),
    db.select().from(accounts).where(eq(accounts.userId, userId)),
    db.select().from(categories).where(eq(categories.userId, userId)),
    db.select().from(transactions).where(eq(transactions.userId, userId)),
    db.select().from(budgets).where(eq(budgets.userId, userId)),
    db.select().from(recurringTransactions).where(eq(recurringTransactions.userId, userId)),
    db.select().from(loans).where(eq(loans.userId, userId)),
    db
      .select({ payment: loanPayments })
      .from(loanPayments)
      .innerJoin(loans, eq(loanPayments.loanId, loans.id))
      .where(eq(loans.userId, userId)),
    db.select().from(statementBatches).where(eq(statementBatches.userId, userId)),
    db.select().from(notifications).where(eq(notifications.userId, userId)),
    db.select().from(weeklyVerdicts).where(eq(weeklyVerdicts.userId, userId)),
    db.select().from(aiConversations).where(eq(aiConversations.userId, userId)),
    db.select().from(subscriptions).where(eq(subscriptions.userId, userId)),
    db
      .select({
        id: mcpTokens.id,
        name: mcpTokens.name,
        scopes: mcpTokens.scopes,
        tokenPrefix: mcpTokens.tokenPrefix,
        lastUsedAt: mcpTokens.lastUsedAt,
        expiresAt: mcpTokens.expiresAt,
        revokedAt: mcpTokens.revokedAt,
        createdAt: mcpTokens.createdAt,
      })
      .from(mcpTokens)
      .where(eq(mcpTokens.userId, userId)),
    familyIds.length > 0
      ? db.select().from(families).where(inArray(families.id, familyIds))
      : Promise.resolve([]),
    familyIds.length > 0
      ? db
          .select()
          .from(familyActivityLog)
          .where(
            and(
              inArray(familyActivityLog.familyId, familyIds),
              eq(familyActivityLog.actorId, userId)
            )
          )
      : Promise.resolve([]),
  ]);

  const data: Record<string, unknown> = {
    profile: {
      email: profile.email,
      fullName: profile.fullName,
      avatarUrl: profile.avatarUrl,
      currency: profile.currency,
      timezone: profile.timezone,
      createdAt: profile.createdAt,
      updatedAt: profile.updatedAt,
    },

    cashflowSettings: settingsRows.map((row) => ({
      safetyBuffer: row.safetyBuffer,
      lowBalanceThreshold: row.lowBalanceThreshold,
      salaryDay: row.salaryDay,
      forecastHorizonDays: row.forecastHorizonDays,
      bounceWarningDays: row.bounceWarningDays,
      notifyInApp: row.notifyInApp,
      notifyEmail: row.notifyEmail,
      notifyPush: row.notifyPush,
      weeklyVerdictEnabled: row.weeklyVerdictEnabled,
      verdictLanguage: row.verdictLanguage,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })),

    accounts: cap(accountRows, 'accounts', truncated),
    categories: cap(categoryRows, 'categories', truncated),
    transactions: cap(transactionRows, 'transactions', truncated),
    budgets: cap(budgetRows, 'budgets', truncated),
    recurringTransactions: cap(recurringRows, 'recurring_transactions', truncated),
    loans: cap(loanRows, 'loans', truncated),
    loanPayments: cap(
      loanPaymentRows.map((row) => row.payment),
      'loan_payments',
      truncated
    ),
    statementBatches: cap(
      statementRows.map((row) => ({
        id: row.id,
        fileName: row.fileName,
        fileType: row.fileType,
        status: row.status,
        parsedCount: row.parsedCount,
        importedCount: row.importedCount,
        duplicateCount: row.duplicateCount,
        skippedCount: row.skippedCount,
        report: row.report,
        committedAt: row.committedAt,
        undoneAt: row.undoneAt,
        createdAt: row.createdAt,
      })),
      'statement_batches',
      truncated
    ),
    notifications: cap(notificationRows, 'notifications', truncated),
    weeklyVerdicts: cap(verdictRows, 'weekly_verdicts', truncated),
    aiConversations: cap(conversationRows, 'ai_conversations', truncated),
    subscriptions: cap(subscriptionRows, 'subscriptions', truncated),

    /** No hash. The prefix is enough to identify a token, and it is not a credential. */
    mcpTokens: cap(tokenRows, 'mcp_tokens', truncated),

    /**
     * Family membership, without the other members.
     *
     * `role` and `status` are the requester's own attributes. The family name is
     * shared context they can already see. Everything about the other people in it is
     * theirs, not the requester's, and a portability export is not a way around that.
     */
    families: cap(
      familyRows.map((family) => ({
        id: family.id,
        name: family.name,
        currency: family.currency,
        createdAt: family.createdAt,
        yourRole: memberships.find((m) => m.familyId === family.id)?.role ?? null,
        youAreOwner: family.ownerId === userId,
      })),
      'families',
      truncated
    ),

    /** Only the events this user performed, not the family's whole history. */
    familyActivity: cap(activityRows, 'family_activity_log', truncated),
  };

  const counts: Record<string, number> = {};
  for (const [key, value] of Object.entries(data)) {
    counts[key] = countOf(value);
  }

  logger.info('Built a user data export', { userId, tables: Object.keys(counts).length });

  return {
    exportVersion: EXPORT_VERSION,
    app: 'PaalMoney',
    generatedAt: new Date().toISOString(),
    note: 'A complete copy of the data PaalMoney holds about you. Amounts are decimal strings exactly as stored, not floating point. Fields listed under `excluded` are omitted on purpose, with the reason.',
    subject: {
      userId: profile.id,
      email: profile.email,
      fullName: profile.fullName,
      currency: profile.currency,
      timezone: profile.timezone,
      memberSince: profile.createdAt.toISOString(),
    },
    counts,
    truncated,
    excluded: EXCLUDED,
    data,
  };
};
