// @vitest-environment node

import { describe, expect, it } from 'vitest';

import { type VoiceExtraction } from './schema';
import { confirmUtterance } from './service';

/**
 * The commit path re-runs the guard, and that is the property worth testing.
 *
 * `/api/voice/transcribe` runs the guard to decide what to show the user, but
 * the extraction travels back to the client and returns over the wire. Nothing
 * forces a caller to send back what it was shown. These cases pin the rule that
 * `confirmUtterance` re-derives the decision from the utterance, so a tampered
 * or stale extraction cannot reach the ledger.
 *
 * Only the pure decision is covered here. `parseUtterance` calls the model and
 * the database, so it is exercised by `pnpm voice:eval` against the real
 * provider rather than mocked into proving the mock.
 */

const baseExtraction: VoiceExtraction = {
  is_transaction: true,
  needs_clarification: false,
  clarification_question: null,
  language: 'en',
  type: 'expense',
  amount: 250,
  currency: 'INR',
  date: '2026-12-31',
  merchant: 'Petrol Bunk',
  item: 'Petrol',
  payment_method: 'cash',
  category: 'Transport',
  original_transcript: 'spent 250 on petrol',
  normalised_text: 'Spent 250 rupees on petrol.',
};

const decide = (utterance: string, extraction: Partial<VoiceExtraction>) =>
  confirmUtterance({
    utterance,
    extraction: { ...baseExtraction, ...extraction },
    today: '2026-12-31',
  });

describe('confirmUtterance re-derives the decision', () => {
  it('allows a write when the utterance supports every field', () => {
    expect(decide('spent 250 on petrol', {}).action).toBe('write');
  });

  it('refuses an amount the speaker never said', () => {
    // The classic failure: the recogniser or the model returns a number that is
    // not in the sentence. The guard must not trust the field just because a
    // client sent it.
    expect(decide('spent 250 on petrol', { amount: 25_000 }).action).toBe('ask');
  });

  it('refuses a direction the speaker never stated', () => {
    // "Amazon 1500" states no direction. A client that posts `type: expense`
    // anyway is posting a guess.
    const decision = decide('Amazon 1500', { type: 'expense', amount: 1500, item: 'Amazon' });

    expect(decision).toMatchObject({ action: 'ask', reason: 'ambiguous_direction' });
  });

  it('refuses a future date', () => {
    const decision = decide('spent 250 on petrol tomorrow', { date: '2027-01-05' });

    expect(decision).toMatchObject({ action: 'ask', reason: 'future_date' });
  });

  it('rejects an utterance that was never a transaction', () => {
    const decision = decide('what is my balance', { is_transaction: false, amount: null });

    expect(decision).toMatchObject({ action: 'reject', reason: 'not_a_transaction' });
  });
});
