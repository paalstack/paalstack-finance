import { z } from 'zod';

/**
 * The structured output every voice utterance must reduce to.
 *
 * Two rules shape this schema, and both come from the product requirement that
 * the assistant must never silently invent financial information:
 *
 * 1. Optional facts are `nullable`, not `optional`. A model that cannot tell
 *    whether something was a merchant should be able to say "I do not know",
 *    and `null` is the only value that says it. `undefined` is not expressible
 *    in a JSON schema, so an omitted field and a guessed field look identical
 *    downstream.
 * 2. Missing critical facts are a *reported state*, not a default. If the
 *    amount or the date is absent from the utterance, `needs_clarification`
 *    must be true and `clarification_question` must ask for exactly the missing
 *    piece. Defaulting the amount to 0 or the date to today is how an
 *    expense tracker quietly corrupts a ledger.
 */

export const voiceTransactionTypeValues = ['income', 'expense', 'transfer'] as const;

export const voicePaymentMethodValues = [
  'cash',
  'upi',
  'card',
  'bank_transfer',
  'netbanking',
  'cheque',
  'wallet',
  'other',
] as const;

export const voiceCurrencyValues = ['INR', 'USD', 'EUR', 'GBP', 'AED', 'SGD'] as const;

export const voiceLanguageValues = ['ta', 'en', 'hi', 'te', 'kn', 'ml', 'mixed'] as const;

export const voiceExtractionSchema = z.object({
  /** False for questions and small talk ("what's my balance?"). */
  is_transaction: z.boolean(),

  /** True when a critical field is absent or genuinely ambiguous. */
  needs_clarification: z.boolean(),

  /**
   * One short question naming only what is missing. Null when nothing is
   * missing. Must not be a general "tell me more".
   */
  clarification_question: z.string().nullable(),

  /** Detected spoken language. `mixed` for code-switched speech. */
  language: z.enum(voiceLanguageValues),

  /** `null` when the utterance is not a transaction or the type is unclear. */
  type: z.enum(voiceTransactionTypeValues).nullable(),

  /** Positive, absolute value. Null when the speaker did not state one. */
  amount: z.number().nullable(),

  /** ISO 4217. Defaults to INR only when the speaker used a rupee word. */
  currency: z.enum(voiceCurrencyValues).nullable(),

  /** Calendar date as YYYY-MM-DD, resolved against the reference date given. */
  date: z.string().nullable(),

  /** Shop or payee as spoken, normalised to Title Case. Null if unstated. */
  merchant: z.string().nullable(),

  /** What was bought or paid for, in English, short noun phrase. */
  item: z.string().nullable(),

  /** How it was paid. Null when the speaker did not say. */
  payment_method: z.enum(voicePaymentMethodValues).nullable(),

  /**
   * A category label from the provided list, or null. The model must not
   * invent a label that is not on the list; the caller maps the label to a
   * category row.
   */
  category: z.string().nullable(),

  /** The speaker's own words, verbatim. Never translated, never cleaned up. */
  original_transcript: z.string(),

  /** Normalised English restatement of the transaction. */
  normalised_text: z.string(),
});

export type VoiceExtraction = z.infer<typeof voiceExtractionSchema>;
export type VoiceTransactionType = (typeof voiceTransactionTypeValues)[number];
export type VoicePaymentMethod = (typeof voicePaymentMethodValues)[number];
export type VoiceLanguage = (typeof voiceLanguageValues)[number];

/**
 * Fields that must be right for the recorded transaction to be *usable*.
 *
 * `merchant` and `item` are excluded deliberately: a user who hears "200 for
 * petrol" recorded without a shop name is mildly annoyed. A user whose balance
 * moved by the wrong amount, or on the wrong day, stops trusting the ledger.
 * The eval weights the two groups accordingly.
 */
export const criticalVoiceFields = ['type', 'amount', 'currency', 'date'] as const;

export type CriticalVoiceField = (typeof criticalVoiceFields)[number];
