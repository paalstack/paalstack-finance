import { listAccounts, listCategories } from '@/lib/api/queries';
import { ExternalServiceError } from '@/lib/utils/error';
import { todayInIndia } from '@/lib/utils/today';

import { categoryLabels, extractVoiceTransaction } from './extract';
import { guardExtraction, type GuardReason } from './guard';
import { type VoiceExtraction } from './schema';

/**
 * The voice path, assembled.
 *
 * Three separate concerns that were each already built and tested but never
 * connected: `extract.ts` turns an utterance into a `VoiceExtraction`,
 * `guard.ts` decides whether that extraction may reach the ledger, and
 * `lib/actions/transaction-actions.ts` owns the write. This module is only the
 * wiring between them, and the wiring carries one decision worth stating:
 *
 * **The guard runs twice, and the second run is the one that matters.**
 *
 * `parse` runs the guard so the user sees write/ask/reject before anything is
 * recorded. `confirm` runs it again against the same utterance, because the
 * client sends back the extraction it was shown. Without the second run, a
 * caller could post an amount the utterance never supported and the guard would
 * have been decoration. The guard is deterministic and takes no model call, so
 * re-running it costs nothing.
 */

/** What the caller may act on, after extraction and the guard. */
export type VoiceParseResult = {
  /** The utterance exactly as transcribed or typed. */
  utterance: string;
  /** What the model heard, whether or not it may be written. Always returned. */
  extraction: VoiceExtraction;
  /** Where it would land, when the guard allows a write. */
  destination: VoiceDestination | null;
  decision:
    | { action: 'write'; warnings: string[] }
    | { action: 'ask'; question: string; reason: GuardReason }
    | { action: 'reject'; message: string; reason: GuardReason };
};

export type VoiceDestination = {
  accountId: string;
  accountName: string;
  accountCurrency: string;
  categoryId: string | null;
  categoryName: string | null;
};

/**
 * Resolves the account a spoken transaction should land in.
 *
 * Voice has no account picker in the utterance, and asking "which account" on
 * every sentence defeats the point of speaking. The default account is the one
 * the user marked as default; `listAccounts` already sorts it first. A user with
 * no accounts gets `null` and the UI sends them to create one, rather than a
 * write failing later with a foreign-key error.
 */
const resolveAccount = async (userId: string) => {
  const accounts = await listAccounts(userId);
  return accounts[0] ?? null;
};

/**
 * Maps a category label from the extraction onto a real category row.
 *
 * The extractor is constrained to `categoryLabels`, which are the seeded
 * category names, so a name match is the intended path. It is still a lookup
 * rather than an assumption: a user who deleted the seeded rows would otherwise
 * get a write with a dangling id. A miss leaves the category null, which files
 * the transaction under Others, and the guard has already warned about it.
 *
 * Exported because `/api/voice/commit` resolves the label itself rather than
 * trusting a category id from the client: an id the caller chose is an id the
 * caller could have chosen badly, and the action's ownership check would then
 * reject a commit the user had already seen confirmed.
 */
export const resolveCategory = async (userId: string, label: string | null) => {
  if (!label) return null;

  const categories = await listCategories(userId);
  const wanted = label.trim().toLowerCase();
  return categories.find((row) => row.name.toLowerCase() === wanted) ?? null;
};

/** The labels the extractor is allowed to choose from, re-exported for the UI. */
export const voiceCategoryLabels = categoryLabels;

/**
 * Extracts one utterance and decides what may be done with it.
 *
 * `today` is resolved in India rather than taken from the client clock: a phone
 * set to the wrong timezone would otherwise let a "yesterday" resolve to the
 * wrong day, and the date is one of the four fields the eval treats as critical.
 */
export const parseUtterance = async ({
  userId,
  utterance,
  today = todayInIndia(),
}: {
  userId: string;
  utterance: string;
  today?: string;
}): Promise<VoiceParseResult> => {
  const [account, categories] = await Promise.all([resolveAccount(userId), listCategories(userId)]);

  // The extractor is constrained to labels that exist for this user, so it can
  // never return a category the write would have to reject.
  const availableLabels = categories
    .filter((row) => row.isSystem || row.userId === userId)
    .map((row) => row.name);

  const extracted = await extractVoiceTransaction({
    utterance,
    referenceDate: today,
    categories: availableLabels.length > 0 ? availableLabels : [...categoryLabels],
  });

  if (extracted.error || !extracted.raw) {
    // The extractor already catches and reports its own failures; surfacing them
    // as 502 keeps a provider outage distinct from "the user said nothing useful".
    throw new ExternalServiceError(
      'AI',
      extracted.error ?? 'The voice extractor returned nothing for that utterance.'
    );
  }

  const extraction = extracted.raw as VoiceExtraction;
  const decision = guardExtraction({ utterance, extraction, today });

  if (decision.action !== 'write') {
    return { utterance, extraction, destination: null, decision };
  }

  if (!account) {
    return {
      utterance,
      extraction,
      destination: null,
      decision: {
        action: 'reject',
        reason: 'not_a_transaction',
        message: 'There is no account to record this against. Create one first, then say it again.',
      },
    };
  }

  const category = await resolveCategory(userId, extraction.category);

  return {
    utterance,
    extraction,
    destination: {
      accountId: account.id,
      accountName: account.name,
      accountCurrency: account.currency,
      categoryId: category?.id ?? null,
      categoryName: category?.name ?? null,
    },
    decision: { action: 'write', warnings: decision.warnings },
  };
};

/**
 * Re-runs the guard on the exact extraction the user was shown.
 *
 * Deliberately does not call the model. A confirm that re-extracted would be
 * free to return a different amount than the one read back, which is the one
 * failure the read-back exists to prevent. The guard needs only the utterance
 * and the extraction, both of which the client already holds, so this is a pure
 * decision and cannot disagree with what was displayed.
 */
export const confirmUtterance = ({
  utterance,
  extraction,
  today = todayInIndia(),
}: {
  utterance: string;
  extraction: VoiceExtraction;
  today?: string;
}) => guardExtraction({ utterance, extraction, today });
