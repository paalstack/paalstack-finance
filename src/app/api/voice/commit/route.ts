import { z } from 'zod';

import { createTransactionAction } from '@/lib/actions/transaction-actions';
import { authenticateRequest } from '@/lib/api/auth';
import { readJsonBody } from '@/lib/api/body';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { created, failure, fromActionResult, handleRouteError } from '@/lib/api/respond';
import { ERROR_CODES } from '@/lib/utils/error';
import { todayInIndia } from '@/lib/utils/today';
import { voiceExtractionSchema } from '@/lib/voice/schema';
import { confirmUtterance, resolveCategory } from '@/lib/voice/service';

/**
 * POST /api/voice/commit
 *
 * The write half of voice capture. The client sends back the utterance and the
 * extraction it was shown, and this re-runs the guard before recording anything.
 *
 * **The guard runs again here, and this is the run that matters.** `/transcribe`
 * ran it to decide what to show the user, but nothing forces a client to honour
 * that decision. Re-running it on the utterance and the extraction means a
 * caller cannot post an amount the sentence never supported, or a direction the
 * speaker never stated. It is deterministic and costs no model call, so the
 * re-check is free.
 *
 * The extraction is validated with `voiceExtractionSchema` rather than trusted:
 * it arrived over the wire, so it is untrusted input even though the app
 * produced a similar object a moment ago.
 */

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

const commitSchema = z.object({
  utterance: z.string().min(1, 'The utterance is missing.').max(2000),
  extraction: voiceExtractionSchema,
  accountId: z.string().uuid('Invalid account').optional(),
  /** Generated per user intent, so a retried commit replays instead of double-posting. */
  idempotencyKey: z.string().min(1, 'idempotencyKey is required.'),
});

export const POST = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const read = await readJsonBody(request);
  if (!read.ok) return read.response;
  const body = read.body;

  const parsed = commitSchema.safeParse(body);
  if (!parsed.success) {
    return failure(
      422,
      ERROR_CODES.VALIDATION_ERROR,
      parsed.error.issues[0]?.message ?? 'Invalid input',
      parsed.error.issues
    );
  }

  const { utterance, extraction, accountId, idempotencyKey } = parsed.data;

  try {
    const decision = confirmUtterance({ utterance, extraction });

    /**
     * A refused commit is a 422, not a silent no-op.
     *
     * The client displayed a write it believed was allowed. If the guard now
     * disagrees, the honest answer is an error naming the reason, because
     * returning success would tell the user their money was recorded when it
     * was not.
     */
    if (decision.action === 'reject') {
      return failure(422, ERROR_CODES.VALIDATION_ERROR, decision.message);
    }

    if (decision.action === 'ask') {
      return failure(422, ERROR_CODES.VALIDATION_ERROR, decision.question, {
        reason: decision.reason,
        needsClarification: true,
      });
    }

    /**
     * The account is required here rather than defaulted.
     *
     * `/transcribe` resolved a destination to show the user, but a commit that
     * silently re-resolved it could land in a different account than the one the
     * user saw confirmed. The client sends the id it displayed.
     */
    if (!accountId) {
      return failure(
        422,
        ERROR_CODES.VALIDATION_ERROR,
        'accountId is required. Send the account the confirmation named.'
      );
    }

    /**
     * Transfers are refused at this layer, matching the MCP write tool.
     *
     * A transfer moves money between two accounts, and the failure mode (wrong
     * destination) is silent. `createTransactionAction` requires a `toAccountId`
     * the utterance does not reliably name, so voice does not attempt it.
     */
    if (extraction.type === 'transfer') {
      return failure(
        422,
        ERROR_CODES.VALIDATION_ERROR,
        'Voice cannot record a transfer yet. Record it as an expense, or use the transaction form.'
      );
    }

    if (extraction.type === null) {
      return failure(422, ERROR_CODES.VALIDATION_ERROR, 'Was that money you spent or received?');
    }

    /**
     * A future date is a plan, not a transaction.
     *
     * Same rule as the MCP write tool: recording it now would put a number into
     * this month's spending that has not happened yet. The guard already asks
     * about this, so reaching here means the client ignored the answer.
     */
    if (extraction.date && extraction.date > todayInIndia()) {
      return failure(
        422,
        ERROR_CODES.VALIDATION_ERROR,
        `${extraction.date} is in the future. Record it on the day it happens.`
      );
    }

    const category = await resolveCategory(auth.user.id, extraction.category);

    const result = await createTransactionAction(
      {
        accountId,
        categoryId: category?.id,
        type: extraction.type,
        status: 'completed',
        amount: extraction.amount ?? 0,
        currency: extraction.currency ?? 'INR',
        date: extraction.date ?? todayInIndia(),
        description: extraction.item ?? extraction.merchant ?? undefined,
        notes: extraction.normalised_text,
        isRecurring: false,
        tags: [],
      },
      idempotencyKey
    );

    if (!result.success) {
      return fromActionResult(result);
    }

    return created({
      transaction: result.data,
      warnings: decision.warnings,
      /** The line the UI reads back so a misheard amount is catchable. */
      confirmation: `${extraction.type === 'income' ? 'Received' : 'Spent'} ${extraction.amount ?? 0} ${extraction.currency ?? 'INR'} for ${extraction.item ?? extraction.merchant ?? 'that'}, dated ${extraction.date ?? 'today'}.`,
    });
  } catch (error) {
    return handleRouteError(error);
  }
};
