import {
  amountIsNumberFragment,
  checkAmountSupported,
  hasMalformedGrouping,
  numberParts,
  spokenNumbers,
} from './amount-check';

import type { VoiceExtraction } from './schema';

/**
 * The gate between an extraction and a write to the ledger.
 *
 * The eval showed the model is strong on amounts (100%) and dates, and weak on
 * exactly one thing that matters more than the rest: it guessed "expense" for
 * "Amazon 1500", where the speaker never said whether money left or arrived.
 * Prompting harder does not fix that class reliably, so this file does not
 * trust `needs_clarification`. It re-derives the decision from the utterance
 * itself and refuses to write when the utterance cannot support the answer.
 *
 * Same reasoning as the ownership predicate on the balance path: the guard is
 * the enforcement point, and it must hold even when the layer above is wrong.
 */

export type GuardDecision =
  | { action: 'write'; transaction: VoiceExtraction; warnings: string[] }
  | { action: 'ask'; question: string; reason: GuardReason }
  | { action: 'reject'; reason: GuardReason; message: string };

export type GuardReason =
  | 'not_a_transaction'
  | 'missing_amount'
  | 'unsupported_amount'
  | 'unverifiable_amount'
  | 'fragmented_amount'
  | 'missing_direction'
  | 'ambiguous_direction'
  | 'implausible_amount'
  | 'fractional_amount'
  | 'malformed_grouping'
  | 'future_date';

/**
 * Amounts at or above this are always read back for confirmation, even when
 * every field is clear. A misheard "fifty thousand" is recoverable in a way a
 * silently posted one is not.
 */
export const CONFIRMATION_THRESHOLD = 10_000;

/**
 * Income is read back from a much lower amount, and the reason is measured
 * rather than guessed.
 *
 * In the first real recording, every expense line passed and every income line
 * failed. "I received 50,000 rupees as salary" posted as 5,000. The number was
 * supported (the recogniser dropped a zero, so "5000" was genuinely in the
 * transcript) and 5,000 is under the old 10,000 threshold, so nothing asked.
 *
 * Expenses are self-correcting: the user sees the balance fall and notices.
 * A short income is not: nobody checks a salary credit that looks plausible,
 * and the error surfaces weeks later at month end with no way to trace it. So
 * income gets read back at any amount a person would notice.
 */
export const INCOME_CONFIRMATION_THRESHOLD = 1_000;

/**
 * Verbs that state a direction on their own. Used to decide whether a bare
 * "<merchant> <amount>" utterance is ambiguous.
 *
 * Deliberately covers the Indian-English and code-switched forms, because
 * "kuduthen" and "anuppunen" carry the same directional weight as "paid".
 */
const OUTGOING_MARKERS = [
  'spent',
  'spend',
  'paid',
  'pay',
  'bought',
  'buy',
  'gave',
  'give',
  'sent',
  'send',
  'debited',
  'charged',
  'purchased',
  'kuduthen',
  'kuduthan',
  'selavu',
  'anuppunen',
  'kharch',
  'kharcha',
  'diya',
  'bheja',
  // Tamil script. Required: without these the guard asked a clarifying
  // question on every Tamil utterance, which defeats the point of a
  // voice-first product for people who do not speak English.
  'வாங்கினேன்',
  'வாங்கினேன்',
  'வாங்கியது',
  'போட்டேன்',
  'குடுத்தேன்',
  'கொடுத்தேன்',
  'செலவு',
  'செலுத்தினேன்',
  'அனுப்பினேன்',
  'சாப்பிட்டேன்',
  // Hindi script.
  'खरीदी',
  'खरीदा',
  'खरीदे',
  'दिया',
  'दिए',
  'दी',
  'भेजा',
  'भेजे',
  'खर्च',
  'चुकाया',
  'लिया',
  // Telugu script.
  'కొన్నాను',
  'కొన్నాము',
  'చెల్లించాను',
  'చెల్లించ',
  'ఇచ్చాను',
  'పంపాను',
  'ఖర్చు',
  'తిన్నాను',
];

const INCOMING_MARKERS = [
  'received',
  'receive',
  'got',
  'get',
  'earned',
  'credited',
  'salary',
  'refund',
  'cashback',
  'kidaithathu',
  'vandhathu',
  'mila',
  'mili',
  // Tamil script: received / came.
  'கிடைத்தது',
  'வந்தது',
  'கிடைத்த',
  /**
   * IndicConformer spells "paid" two more ways than the pack did.
   *
   * The pack wrote கட்டினேன் for a bill paid. The model returns பண்ணேன் for a
   * Tanglish "pay pannen", and without this the guard asked "was that money you
   * spent or received?" on an utterance that plainly said spent.
   */
  'பண்ணேன்',
  'பண்ணேன்',
  'செலவாட்சி',
  // Hindi script: came / received.
  'आया',
  'आयी',
  'मिली',
  'मिला',
  'मिले',
  // Telugu script: came / received.
  'వచ్చింది',
  'వచ్చాయి',
];

const hasMarker = (text: string, markers: string[]): boolean =>
  markers.some((marker) => text.includes(marker));

/**
 * English money shorthand drops the verb: "5k for flight tickets", "200 petrol".
 * A "for <thing>" clause with no incoming verb is a spend, not a receipt. This
 * is the one structural case the marker lists miss.
 */
const looksLikeBareSpend = (text: string): boolean =>
  // Digits ("5k for x", "200 on petrol") or number words ("two thousand rupees
  // for rent"). Deliberately anchored to the start so a mid-sentence "for"
  // cannot rescue a genuine "Amazon 1500".
  /^\s*(?:rs\.?\s*)?(?:[\d,.]+|[a-z\s]{3,40}?)\s*(?:k|thousand|lakh|rupees?|ruba)?\s+(?:for|on)\s+\S/i.test(
    text
  );

/**
 * True when the utterance itself names a direction, regardless of what the
 * model decided. This is the check the model failed on gap-02.
 */
export const utteranceStatesDirection = (utterance: string): boolean => {
  const text = utterance.toLowerCase().trim();
  if (hasMarker(text, OUTGOING_MARKERS) || hasMarker(text, INCOMING_MARKERS)) return true;
  return looksLikeBareSpend(text);
};

/** True when the utterance states both directions, which is a transfer. */
export const utteranceIsTransferLike = (utterance: string): boolean => {
  const text = utterance.toLowerCase();
  return hasMarker(text, OUTGOING_MARKERS) && hasMarker(text, INCOMING_MARKERS);
};

/**
 * Upper bound on a single personal transaction. Anything above this is almost
 * certainly a misheard number ("five lakh" heard as "fifty lakh"), and posting
 * it would corrupt the balance by an order of magnitude.
 */
export const MAX_PLAUSIBLE_AMOUNT = 50_00_000;

export const guardExtraction = ({
  utterance,
  extraction,
  today,
}: {
  utterance: string;
  extraction: VoiceExtraction;
  /** Reference date, YYYY-MM-DD. */
  today: string;
}): GuardDecision => {
  const warnings: string[] = [];

  if (!extraction.is_transaction) {
    return {
      action: 'reject',
      reason: 'not_a_transaction',
      message: 'That was not a transaction, so nothing was recorded.',
    };
  }

  if (extraction.amount === null || extraction.amount <= 0) {
    return {
      action: 'ask',
      reason: 'missing_amount',
      question: extraction.clarification_question ?? 'How much was it?',
    };
  }

  if (extraction.amount > MAX_PLAUSIBLE_AMOUNT) {
    return {
      action: 'ask',
      reason: 'implausible_amount',
      question: `That is ${extraction.amount.toLocaleString('en-IN')} ${extraction.currency ?? 'INR'}. Is that the right amount?`,
    };
  }

  /**
   * The amount must be the number the speaker said, not a piece of it.
   *
   * "ஆயிரத்து ஐந்நூறு ரூபாய்" is one thousand five hundred. The extractor
   * returned 100, which is a fragment of the number rather than a guess at it,
   * and the support check passes 100 only because 100 is also spoken inside
   * 1500. Posting it would record a 1,500 expense as 100.
   */
  if (amountIsNumberFragment(extraction.amount, utterance)) {
    const total = numberParts(utterance)[0] ?? extraction.amount;
    return {
      action: 'ask',
      reason: 'fragmented_amount',
      question: `I heard ${formatAmount(extraction)} but the amount sounds like ${total.toLocaleString('en-IN')}. Which is right?`,
    };
  }

  /**
   * The amount must be traceable to a number the speaker actually said.
   *
   * The real recording produced 100 for "one thousand five hundred", 1000 for
   * "one and a half thousand", and 100000 for "one and a half lakh". All three
   * were positive, all three were plausible, and all three would have posted.
   * Plausibility is not the same as support.
   *
   * When the utterance contains a number and none of them match the extracted
   * amount, this is a recognition or extraction failure, not a transaction.
   */
  /**
   * A fractional amount nobody mentioned paise for is a mangled number.
   *
   * The recogniser returned "45.5" for a salary of 45,000, and 45.5 rupees is
   * not a salary - it is a lost digit turned into a decimal point. Amounts with
   * paise are rare in this product and always spoken explicitly ("fifteen fifty",
   * "fifteen rupees fifty paise"), so a silent fraction is a recognition error
   * rather than a precise price.
   *
   * This is the only class of recogniser damage the guard can see, because the
   * transcript is its input: when the number itself is dropped before it
   * arrives, nothing downstream can recover it.
   */
  const mentionsPaise = /\bpaise\b|பைசா|पैसा|పైసా/i.test(utterance);
  if (!mentionsPaise && Math.abs(extraction.amount - Math.round(extraction.amount)) > 0.001) {
    return {
      action: 'ask',
      reason: 'fractional_amount',
      question: `I heard ${formatAmount(extraction)}, which has paise. Was that ${Math.round(extraction.amount).toLocaleString('en-IN')}?`,
    };
  }

  /**
   * An amount the transcript cannot account for at all.
   *
   * `checkAmountSupported` returns supported when it finds no number to compare
   * against, on the reasoning that `missing_amount` owns the numberless case.
   * That reasoning holds only while the extracted amount is null. When the
   * transcript has no number anywhere and the extractor returned one anyway, the
   * figure is not a misreading of a spoken number, it is an invention, and
   * nothing downstream can catch it because there is nothing to contradict.
   *
   * This is not hypothetical. The street batch produced exactly that: "ஆயிரம்
   * ரூபாய் மருந்து வாங்கினேன்" (a thousand rupees of medicine) was recognised as
   * "ஆயரும் ரூபாய் ...", where ஆயிரம் (thousand) became a non-word. The
   * transcript still named rupees, the extractor returned 6, the support check
   * found no numbers and passed it, and 6 rupees of medicine was written.
   *
   * A currency word with no number beside it is the signature: the speaker named
   * money and the recogniser ate the figure. Asking is the only honest answer,
   * because the guard's evidence is the transcript and the figure is not in it.
   */
  if (spokenNumbers(utterance).length === 0) {
    return {
      action: 'ask',
      reason: 'unverifiable_amount',
      question: `I heard ${formatAmount(extraction)} but not the number you said. How much was it?`,
    };
  }

  /**
   * A number that lost a digit on the way out of the recogniser.
   *
   * "22,00" is not a number. A comma is a thousands separator and both the
   * Western and Indian groupings end in three digits, so a final group of two
   * is a digit that went missing. The extractor reads it as 2,200, the support
   * check agrees because "22,00" really is in the transcript, and the ledger
   * takes a number that is ten times too small.
   *
   * Measured on ten English clips through tinyasr: "22,000" heard as "22,00",
   * "12,000" as "12,00", "5,000" as "5,00". Three silent ten-times errors in
   * one batch, and none of them detectable from the transcript, because the
   * transcript is the thing that is damaged.
   *
   * The check is on the utterance, not the amount, because the amount is what
   * the damaged text produced. Only the shape of the spoken number can tell.
   */
  if (hasMalformedGrouping(utterance)) {
    return {
      action: 'ask',
      reason: 'malformed_grouping',
      question: `I heard ${formatAmount(extraction)}, but the number in the transcript looks like it lost a digit. How much was it?`,
    };
  }

  const support = checkAmountSupported(extraction.amount, utterance);
  if (!support.supported) {
    const heard = support.heard
      .map((entry) => entry.value.toLocaleString('en-IN'))
      .slice(0, 3)
      .join(' or ');
    return {
      action: 'ask',
      reason: 'unsupported_amount',
      question: `I heard ${formatAmount(extraction)} but the amount in "${utterance}" sounds like ${heard}. Which is right?`,
    };
  }

  if (extraction.type === null) {
    return {
      action: 'ask',
      reason: 'missing_direction',
      question: extraction.clarification_question ?? 'Was that money you spent or received?',
    };
  }

  /**
   * The gap-02 case. The model filled `type` with "expense" on an utterance
   * that never said whether money left. When the utterance carries no
   * directional verb, the type is the model's guess, not the speaker's
   * statement, so it cannot be written without asking.
   *
   * A transfer is exempt: "moved 5000 from savings to current" states both
   * sides and needs no verb in the marker list.
   */
  if (extraction.type !== 'transfer' && !utteranceStatesDirection(utterance)) {
    return {
      action: 'ask',
      reason: 'ambiguous_direction',
      question: `Was that ${formatAmount(extraction)} you spent or received?`,
    };
  }

  if (extraction.currency === null) {
    warnings.push('Currency was not stated; INR assumed.');
  }

  if (extraction.date === null) {
    warnings.push(`No date was stated; ${today} used.`);
  } else if (extraction.date > today) {
    return {
      action: 'ask',
      reason: 'future_date',
      question: `${extraction.date} is in the future. Did you mean a different date?`,
    };
  }

  if (extraction.category === null) {
    warnings.push('No category matched; the transaction will be filed under Others.');
  }

  const threshold =
    extraction.type === 'income' ? INCOME_CONFIRMATION_THRESHOLD : CONFIRMATION_THRESHOLD;
  if (extraction.amount >= threshold) {
    warnings.push(`Read back to the user before it is trusted: ${formatAmount(extraction)}.`);
  }

  return { action: 'write', transaction: extraction, warnings };
};

const formatAmount = (extraction: VoiceExtraction): string => {
  const currency = extraction.currency ?? 'INR';
  const symbol = currency === 'INR' ? '₹' : '';
  const value = (extraction.amount ?? 0).toLocaleString('en-IN');
  return symbol ? `${symbol}${value}` : `${value} ${currency}`;
};

/**
 * The line spoken back after a successful write. Reading the result back is
 * what makes a hands-free confirmation safe: the user hears what was recorded
 * and can correct it in the same breath, without a screen.
 */
export const buildConfirmationUtterance = (
  transaction: VoiceExtraction,
  options: { categoryLabel?: string } = {}
): string => {
  const direction = transaction.type === 'income' ? 'Received' : 'Spent';
  const what = transaction.merchant ?? transaction.item ?? options.categoryLabel ?? 'a transaction';
  const when =
    transaction.date === null
      ? ''
      : ` on ${new Date(transaction.date).toLocaleDateString('en-IN')}`;

  return `${direction} ${formatAmount(transaction)} on ${what}${when}. Say undo to remove it.`;
};
