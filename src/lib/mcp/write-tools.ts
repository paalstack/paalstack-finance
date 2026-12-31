import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

import { createTransactionAction } from '@/lib/actions/transaction-actions';
import { findAccount } from '@/lib/api/queries';
import { consumeRateLimit } from '@/lib/api/rate-limit';
import { db } from '@/lib/db';
import { idempotencyKeys } from '@/lib/db/schema/idempotency-keys';
import { formatCurrency } from '@/lib/utils/currency';
import { ValidationError } from '@/lib/utils/error';
import {
  CONFIRMATION_THRESHOLD,
  INCOME_CONFIRMATION_THRESHOLD,
  MAX_PLAUSIBLE_AMOUNT,
} from '@/lib/voice/guard';

import { assertScope, hasScope, type McpPrincipal } from './tokens';
import { type FinanceTool } from './tools';

/**
 * The one write tool.
 *
 * `add_transaction` is the whole product in one call: an assistant hears or is
 * told "coffee, 120 rupees", and this records it. Everything else here is about
 * making that safe enough to run without a human confirming each write.
 *
 * Six decisions, each closing a specific failure:
 *
 *   1. **`idempotencyKey` is required.** Agent retries are the normal case, not
 *      an edge case: a client that times out, retries and posts twice has just
 *      doubled an expense. `createTransactionAction` dedupes only when a key is
 *      passed (`transaction-actions.ts:76`), so this tool refuses without one
 *      rather than inventing a random value. A random default would look correct
 *      and silently un-solve what the REST layer was hardened for.
 *   2. **The `write` scope is checked first, before any other work.** A token
 *      minted to answer questions must not be able to move a balance, and this is
 *      the only place that enforces it for MCP.
 *   3. **The account is named in the read-back.** "₹120 recorded" is not
 *      verifiable by the user; "Spent ₹120 on HDFC Savings for coffee, dated
 *      2026-12-31" is. A misheard number is recoverable when it is read back and
 *      not recoverable when it is not.
 *   4. **The voice guard's numeric rules are reused as input validation, not as
 *      authorization.** `guardExtraction` takes a `VoiceExtraction` and an
 *      utterance and returns write/ask/reject; that shape does not exist here. So
 *      the thresholds are imported from `guard.ts` and applied directly, rather
 *      than copied with new magic numbers that could drift.
 *   5. **A replay is reported as a replay.** The database knows whether the key
 *      was already claimed; a timestamp heuristic would guess.
 *   6. **A rate limit, because a write moves money.** A runaway retry loop posting
 *      hundreds of transactions a minute is a bug, not an attack, and the fix is
 *      to stop it at the door.
 *
 * Not exposed here, deliberately: `type: 'transfer'`. A transfer moves money
 * between two accounts and the failure mode (wrong destination) is silent and
 * expensive. It needs its own tool with a read-back naming both sides.
 */

/**
 * Today as YYYY-MM-DD in the user's own day.
 *
 * `new Date().toISOString().slice(0, 10)` is UTC, which is wrong for the five and
 * a half hours after midnight IST: a transaction recorded at 02:00 local would be
 * dated yesterday. This product is Indian-first, so the check names the zone
 * explicitly rather than trusting the server clock, which on Vercel is UTC.
 */
export const todayInIndia = (now = new Date()): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);

/**
 * The tool's input.
 *
 * `amount` is a plain number, not a string: every MCP client sends JSON and a
 * model naturally emits `120`, not `"120.00"`. `date` is optional and defaults to
 * today rather than being required, because "record this" without a date means
 * now, and refusing it would cost a round trip to learn nothing.
 */
const addTransactionSchema = z.object({
  accountId: z
    .string()
    .uuid()
    .describe('The account to record against. Get one from get_accounts.'),
  amount: z
    .number()
    .positive('Amount must be greater than zero.')
    .max(
      MAX_PLAUSIBLE_AMOUNT,
      `That is over ${MAX_PLAUSIBLE_AMOUNT.toLocaleString('en-IN')} rupees, which is almost certainly a misheard number. Confirm the figure before recording it.`
    )
    .describe('The amount in rupees, greater than zero.'),
  type: z
    .enum(['income', 'expense'])
    .describe('Whether money left the account (expense) or arrived (income).'),
  date: z
    .string()
    .date()
    .optional()
    .describe('The day it happened, YYYY-MM-DD. Omit for today. A future date is refused.'),
  categoryId: z.string().uuid().optional().describe('Optional. Get one from get_categories.'),
  description: z.string().max(255).optional().describe("What it was for, in the user's words."),
  idempotencyKey: z
    .string({
      error:
        'idempotencyKey is required. Send the id of this tool call, so a retry returns the original row instead of recording the transaction twice.',
    })
    .min(1, 'idempotencyKey must not be empty.')
    .describe(
      'A unique id for this write. Use the tool-call id. A retry with the same key returns the original row and writes nothing.'
    ),
});

/** What `add_transaction` returns: the row, the line to read back, and whether it replayed. */
export type AddTransactionResult = {
  transaction: {
    id: string;
    type: string;
    amount: number;
    currency: string;
    date: string;
    description: string | null;
    accountId: string;
    accountName: string;
    categoryId: string | null;
    familyId: string | null;
  };
  /** The sentence the assistant must relay verbatim. */
  confirmation: string;
  /** True when this call returned an earlier write instead of creating a new one. */
  replayed: boolean;
  /** Non-blocking notes worth relaying, e.g. that the amount is large. */
  warnings: string[];
};

/**
 * Whether this key was already claimed and completed for this user.
 *
 * Asked before the write, because the action discards the replay flag: on a
 * replay it returns the stored row through the same `{ success, data }` shape as
 * a fresh insert. Reading the key row first is how the tool can say "already
 * recorded" instead of telling the user their balance moved twice when it moved
 * once.
 *
 * A key that exists but is still `in_progress` is not reported here: the action
 * will raise a `ConflictError` for it, which is the correct answer and should not
 * be pre-empted.
 */
const alreadyCompleted = async (userId: string, key: string): Promise<string | null> => {
  const [row] = await db
    .select({ status: idempotencyKeys.status, response: idempotencyKeys.response })
    .from(idempotencyKeys)
    .where(and(eq(idempotencyKeys.userId, userId), eq(idempotencyKeys.key, key.trim())))
    .limit(1);

  if (row?.status !== 'completed') return null;

  const stored = row.response as { id?: unknown } | null;
  return typeof stored?.id === 'string' ? stored.id : null;
};

/**
 * Builds the write tool for one verified principal.
 *
 * Takes the principal rather than a bare userId because the scope check is the
 * first thing it does, and passing an id alone would make it possible to build
 * this tool for a caller that has no write permission.
 */
export const createWriteTools = (principal: McpPrincipal): FinanceTool[] => [
  {
    name: 'add_transaction',
    title: 'Record a transaction',
    description:
      'Record one income or expense against an account. Requires a token with the write scope, and always requires an idempotencyKey (use the tool-call id) so a retry cannot record it twice. The result carries a confirmation line naming the account and amount: relay it to the user so a misheard number can be caught. Transfers are not supported here.',
    inputSchema: addTransactionSchema,
    execute: async (input: z.infer<typeof addTransactionSchema>) => {
      // ── 1. scope, before anything else ──────────────────────────────────
      // Throws ForbiddenError naming the fix. The SDK turns a throw into an
      // isError result, so the agent sees why and what to do about it.
      assertScope(principal, 'write');

      // ── 2. rate limit, so a retry loop cannot flood the ledger ──────────
      const retryAfter = consumeRateLimit(principal.userId, 'write');
      if (retryAfter !== null) {
        throw new ValidationError(
          `Too many writes from this token. Try again in ${retryAfter} second${retryAfter === 1 ? '' : 's'}.`
        );
      }

      // ── 3. date, resolved and sanity-checked before the row is built ────
      const today = todayInIndia();
      const date = input.date ?? today;

      if (date > today) {
        // A future date is a plan, not a transaction. Recording it now would put
        // a number into this month's spending that has not happened yet.
        throw new ValidationError(
          `That date is in the future: ${date}, and today is ${today}. Record it on the day it happens, or send the real date.`
        );
      }

      /**
       * A fractional amount nobody would say is a mangled number.
       *
       * Same rule and reasoning as `guard.ts`: the recogniser once returned "45.5"
       * for a salary of 45,000, and 45.5 rupees is not a salary, it is a lost
       * digit turned into a decimal point. Amounts with paise are always spoken
       * explicitly ("fifteen fifty"), so a silent fraction is a damaged figure.
       *
       * Unlike the voice path this cannot inspect an utterance, so it refuses and
       * offers the whole-rupee reading rather than guessing which was meant.
       */
      const fraction = Math.abs(input.amount - Math.round(input.amount));
      if (fraction > 0.001) {
        const asWhole = Math.round(input.amount * 100);
        throw new ValidationError(
          `${input.amount} is not a whole rupee amount. If you meant ${asWhole}, send ${asWhole}. If the paise are real, say so and send it again.`
        );
      }

      // ── 4. the account must be readable, so the read-back can name it ───
      const account = await findAccount(principal.userId, input.accountId);
      if (!account) {
        throw new ValidationError(
          'No account with that id is visible to this token. Call get_accounts and use an id from there.'
        );
      }

      // ── 5. was this key already used? ──────────────────────────────────
      const priorId = await alreadyCompleted(principal.userId, input.idempotencyKey);

      // ── 6. the write itself, through the existing action ────────────────
      /**
       * Reused rather than reimplemented. `createTransactionAction` re-checks
       * account ownership, resolves the family from the account, validates the
       * category, applies the balance effect and writes the idempotency claim, all
       * inside one database transaction. A second write path here would be a
       * second place for the balance rule to be wrong.
       *
       * `status: 'completed'` is fixed on purpose: a pending transaction does not
       * move the balance, and a caller who said they spent the money meant it
       * happened. `isRecurring` and `tags` are the schema's own defaults, supplied
       * explicitly because this input type is the parsed shape.
       */
      const result = await createTransactionAction(
        {
          accountId: input.accountId,
          categoryId: input.categoryId,
          type: input.type,
          status: 'completed',
          amount: input.amount,
          currency: account.currency,
          date,
          description: input.description,
          isRecurring: false,
          tags: [],
        },
        input.idempotencyKey
      );

      if (!result.success) {
        // The action's messages are already written for a person to act on. Pass
        // them through rather than replacing them with something vaguer.
        throw new ValidationError(result.error);
      }

      const row = result.data;
      const amount = Number(row.amount);

      /**
       * A replay is a success, not a duplicate.
       *
       * Confirmed by id rather than by timing: the stored response names the row
       * that was originally written, so a match means this call returned it
       * instead of inserting. Reporting a replay as a fresh write would tell the
       * user their balance moved twice when it moved once.
       */
      const replayed = priorId !== null && priorId === row.id;

      const warnings: string[] = [];
      if (input.type === 'income' && amount >= INCOME_CONFIRMATION_THRESHOLD) {
        warnings.push(
          'Income is the side where a short number goes unnoticed for weeks, so read the confirmation back before the user relies on it.'
        );
      }
      if (amount >= CONFIRMATION_THRESHOLD) {
        warnings.push('Large amount. Read the confirmation back and get agreement.');
      }

      const confirmation = `${input.type === 'income' ? 'Received' : 'Spent'} ${formatCurrency(amount, { currency: row.currency })} on ${account.name} for ${row.description ?? 'no description given'}, dated ${row.transactionDate}.`;

      const payload: AddTransactionResult = {
        transaction: {
          id: row.id,
          type: row.type,
          amount,
          currency: row.currency,
          date: row.transactionDate,
          description: row.description,
          accountId: row.accountId,
          accountName: account.name,
          categoryId: row.categoryId,
          familyId: row.familyId,
        },
        confirmation: replayed
          ? `${confirmation} Already recorded: this idempotency key was used before, so nothing was written again.`
          : confirmation,
        replayed,
        warnings,
      };

      /**
       * The plain payload, not a wrapped result.
       *
       * `server.ts` wraps every tool's return value in `toolResult`, so returning
       * one from here produced `{ content: [...], structuredContent: { content,
       * structuredContent } }` and a client reading `structuredContent.transaction`
       * got undefined. The read tools return plain objects for the same reason.
       */
      return payload;
    },
  },
];

/** The write tool's names, so a test asserts the set rather than a count. */
export const WRITE_TOOL_NAMES = ['add_transaction'] as const;

/** True when the principal may see the write tool at all. */
export const canWrite = (scopes: readonly string[]): boolean => hasScope(scopes, 'write');
