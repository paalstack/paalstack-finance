import { z } from 'zod';

import { decodeCursor, paginate } from '@/lib/api/pagination';
import {
  assertReadableFamily,
  findTransaction,
  listAccounts,
  listCategories,
  listTransactions,
  transactionCursor,
} from '@/lib/api/queries';
import {
  budgetProgress,
  dashboardSummary,
  monthlyTrend,
  spendingByCategory,
} from '@/lib/api/reports';
import { roundCurrency } from '@/lib/utils/currency';
import { getCurrentMonthRange, toISODateString } from '@/lib/utils/date';

/**
 * The six read tools an MCP client can call.
 *
 * These are definitions, not registrations: each one is a zod input schema plus
 * an `execute` closed over a verified `userId`. `server.ts` registers them, which
 * keeps the transport out of the part worth testing and means a tool can be
 * exercised directly in a test with no MCP client involved.
 *
 * Three rules every tool here follows, and the reason for each:
 *
 *   1. **`userId` comes from the closure, never from input.** A model cannot ask
 *      for somebody else's data because there is no field in which to ask. Same
 *      shape as `createFinanceTools(userId)` in `lib/ai/tools.ts`.
 *   2. **A `familyId` filter is validated before it is used.** An unchecked
 *      filter returns an empty list for another family, which reads as "no data"
 *      rather than "not yours", and that ambiguity is what produces the wrong fix.
 *   3. **Reads are bounded.** `get_transactions` takes a limit and a cursor and
 *      refuses to walk the whole ledger; an agent answering "what did I spend
 *      last year" should call the summary tool, not page through rows.
 */

/** Ceiling on rows in one `get_transactions` page. */
export const MAX_TRANSACTION_PAGE = 100;

/** Default page size, matching the REST list so the two agree on "a page". */
export const DEFAULT_TRANSACTION_PAGE = 20;

/** A tool definition: schema, description, and the function that runs it. */
export type FinanceTool = {
  name: string;
  title: string;
  description: string;
  inputSchema: z.ZodType;
  execute: (input: never) => Promise<unknown>;
};

/** Current month, or the caller's explicit range. */
const monthRange = (from?: string, to?: string): { from: string; to: string } => {
  if (from && to) return { from, to };
  const month = getCurrentMonthRange();
  return { from: toISODateString(month.from), to: toISODateString(month.to) };
};

/** Shared by every date-ranged tool, so the pair rule is stated once. */
const dateRangeShape = {
  familyId: z.string().uuid().optional().describe('Restrict to one family you belong to.'),
  from: z
    .string()
    .date()
    .optional()
    .describe('Start of the range, YYYY-MM-DD. Omit both dates for the current month.'),
  to: z.string().date().optional().describe('End of the range, YYYY-MM-DD, inclusive.'),
};

/**
 * Enforces the both-or-neither rule for a date pair.
 *
 * Sending `from` alone describes a half-open range, and the honest answer to
 * "from July with no end" is ambiguous: today, or forever? Guessing produces a
 * number the user did not ask for and cannot correct.
 */
const assertDatePair = (input: { from?: string; to?: string }): void => {
  if ((input.from === undefined) !== (input.to === undefined)) {
    throw new Error('Provide both from and to, or neither. One alone is an ambiguous range.');
  }
  if (input.from && input.to && input.from > input.to) {
    throw new Error('from must not be after to.');
  }
};

/**
 * Wraps a value as an MCP tool result.
 *
 * `structuredContent` is set for objects so a client that understands it does not
 * have to re-parse the JSON string, and the text form is always present because
 * that is what every client can read.
 */
export const toolResult = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
  ...(typeof value === 'object' && value !== null
    ? { structuredContent: value as Record<string, unknown> }
    : {}),
});

/**
 * Builds the six read tools for one verified user.
 *
 * Order matters for a reader, not for the protocol: accounts and categories come
 * first because a caller needs them to interpret anything else, and the write
 * tool that arrives in T7 needs both to supply its foreign keys.
 */
export const createReadTools = (userId: string): FinanceTool[] => [
  {
    name: 'get_accounts',
    title: 'List accounts',
    description:
      'The accounts this user can see, with current balances. Use this first when you need an accountId: every transaction belongs to an account, and a transfer needs two.',
    inputSchema: z.object({
      familyId: z
        .string()
        .uuid()
        .optional()
        .describe('Restrict to one family you belong to. Omit for everything you can read.'),
    }),
    execute: async (input: { familyId?: string }) => {
      if (input.familyId) await assertReadableFamily(userId, input.familyId);

      const rows = await listAccounts(userId, input.familyId ?? null);

      return {
        accounts: rows.map((row) => ({
          id: row.id,
          name: row.name,
          type: row.type,
          balance: roundCurrency(parseFloat(row.balance)),
          currency: row.currency,
          isDefault: row.isDefault,
          familyId: row.familyId,
        })),
      };
    },
  },
  {
    name: 'get_categories',
    title: 'List categories',
    description:
      'The categories available for classifying a transaction, including the shared system ones. Use this when you need a categoryId. Categories are per user and are not family-scoped.',
    inputSchema: z.object({}),
    execute: async () => {
      const rows = await listCategories(userId);

      return {
        categories: rows.map((row) => ({
          id: row.id,
          name: row.name,
          type: row.type,
          icon: row.icon,
          color: row.color,
          isSystem: row.isSystem,
          parentId: row.parentId,
        })),
      };
    },
  },
  {
    name: 'get_transactions',
    title: 'List transactions',
    description:
      'One page of transactions, newest first. Pass nextCursor back as cursor to continue. Use get_spending_summary for totals rather than paging through everything.',
    inputSchema: z.object({
      familyId: z.string().uuid().optional(),
      accountId: z.string().uuid().optional(),
      categoryId: z.string().uuid().optional(),
      type: z.enum(['income', 'expense', 'transfer']).optional(),
      status: z.enum(['pending', 'completed', 'cancelled']).optional(),
      from: z.string().date().optional().describe('YYYY-MM-DD, inclusive.'),
      to: z.string().date().optional().describe('YYYY-MM-DD, inclusive.'),
      search: z.string().min(1).max(100).optional().describe('Matches description or notes.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_TRANSACTION_PAGE)
        .default(DEFAULT_TRANSACTION_PAGE)
        .describe(`Rows per page, at most ${MAX_TRANSACTION_PAGE}.`),
      cursor: z.string().min(1).optional().describe('The nextCursor from the previous page.'),
    }),
    execute: async (input: {
      familyId?: string;
      accountId?: string;
      categoryId?: string;
      type?: string;
      status?: string;
      from?: string;
      to?: string;
      search?: string;
      limit: number;
      cursor?: string;
    }) => {
      if (input.familyId) await assertReadableFamily(userId, input.familyId);
      assertDatePair(input);

      const rows = await listTransactions({
        userId,
        familyId: input.familyId ?? null,
        accountId: input.accountId,
        categoryId: input.categoryId,
        type: input.type,
        status: input.status,
        from: input.from,
        to: input.to,
        search: input.search,
        // One extra row is fetched to detect another page; `paginate` trims it.
        limit: input.limit + 1,
        cursor: input.cursor ? decodeCursor(input.cursor) : null,
      });

      const page = paginate(rows, input.limit, transactionCursor);

      return {
        transactions: page.items.map((row) => ({
          id: row.id,
          type: row.type,
          status: row.status,
          amount: roundCurrency(parseFloat(row.amount)),
          currency: row.currency,
          date: row.transactionDate,
          description: row.description,
          notes: row.notes,
          accountId: row.accountId,
          categoryId: row.categoryId,
          toAccountId: row.toAccountId,
          familyId: row.familyId,
        })),
        nextCursor: page.nextCursor,
        hasNextPage: page.hasNextPage,
        limit: input.limit,
      };
    },
  },
  {
    name: 'get_transaction',
    title: 'Get one transaction',
    description:
      'A single transaction by id. Returns an error rather than an empty result when the id is not one this user can read, so "not found" and "not yours" cannot be confused.',
    inputSchema: z.object({
      id: z.string().uuid().describe('The transaction id.'),
    }),
    execute: async (input: { id: string }) => {
      const row = await findTransaction(userId, input.id);
      if (!row) {
        throw new Error('No transaction with that id is visible to this account.');
      }

      return {
        id: row.id,
        type: row.type,
        status: row.status,
        amount: roundCurrency(parseFloat(row.amount)),
        currency: row.currency,
        date: row.transactionDate,
        description: row.description,
        notes: row.notes,
        tags: row.tags ?? [],
        accountId: row.accountId,
        categoryId: row.categoryId,
        toAccountId: row.toAccountId,
        familyId: row.familyId,
        isRecurring: row.isRecurring,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
    },
  },
  {
    name: 'get_spending_summary',
    title: 'Spending summary',
    description:
      'Totals for a period: income, expenses, net savings, total balance, a per-category breakdown and a monthly trend. Defaults to the current month. This is the tool for "how much did I spend", not get_transactions.',
    inputSchema: z.object({
      ...dateRangeShape,
      type: z
        .enum(['expense', 'income'])
        .default('expense')
        .describe('Which side the category breakdown describes.'),
      months: z
        .number()
        .int()
        .min(1)
        .max(24)
        .default(6)
        .describe('How many months of trend to include.'),
    }),
    execute: async (input: {
      familyId?: string;
      from?: string;
      to?: string;
      type: 'expense' | 'income';
      months: number;
    }) => {
      if (input.familyId) await assertReadableFamily(userId, input.familyId);
      assertDatePair(input);

      const range = monthRange(input.from, input.to);

      const [summary, byCategory, trend] = await Promise.all([
        dashboardSummary(userId, range.from, range.to),
        spendingByCategory(userId, range.from, range.to, input.type),
        monthlyTrend(userId, input.months),
      ]);

      return {
        period: range,
        totalBalance: summary.totalBalance,
        totalIncome: summary.totalIncome,
        totalExpenses: summary.totalExpenses,
        netSavings: summary.netSavings,
        currency: summary.currency,
        byCategory,
        monthlyTrend: trend,
        // `monthlyTrend` resolves readable families internally and has no
        // narrowing parameter. Saying so beats a family filter that silently
        // does nothing to one of the four things this tool returns.
        note:
          input.familyId === undefined
            ? undefined
            : 'Totals and the category breakdown honour familyId. monthlyTrend covers everything you can read, because a family-wide trend is not implemented.',
      };
    },
  },
  {
    name: 'get_budget_status',
    title: 'Budget status',
    description:
      'Every active budget against what has been spent in its own period window, with percent used and whether it is over. No arguments.',
    inputSchema: z.object({}),
    execute: async () => {
      const rows = await budgetProgress(userId);

      return {
        budgets: rows.map((row) => ({
          budgetId: row.budgetId,
          name: row.name,
          limit: row.limit,
          spent: row.spent,
          remaining: row.remaining,
          percentUsed: row.percentUsed,
          currency: row.currency,
          period: row.period,
          isOverBudget: row.isOverBudget,
        })),
      };
    },
  },
];

/** Every read tool name, so a test can assert the set rather than a count. */
export const READ_TOOL_NAMES = [
  'get_accounts',
  'get_categories',
  'get_transactions',
  'get_transaction',
  'get_spending_summary',
  'get_budget_status',
] as const;
