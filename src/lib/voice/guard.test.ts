import { describe, expect, it } from 'vitest';

import {
  CONFIRMATION_THRESHOLD,
  INCOME_CONFIRMATION_THRESHOLD,
  buildConfirmationUtterance,
  guardExtraction,
  utteranceStatesDirection,
  type GuardReason,
} from './guard';
import { voiceExtractionSchema, type VoiceExtraction } from './schema';

const TODAY = '2026-12-30';

const extraction = (overrides: Partial<VoiceExtraction> = {}): VoiceExtraction => ({
  is_transaction: true,
  needs_clarification: false,
  clarification_question: null,
  language: 'en',
  type: 'expense',
  amount: 200,
  currency: 'INR',
  date: TODAY,
  merchant: null,
  item: 'petrol',
  payment_method: null,
  category: 'Transport',
  original_transcript: 'spent 200 on petrol',
  normalised_text: 'Spent ₹200 on petrol',
  ...overrides,
});

describe('utteranceStatesDirection', () => {
  it('recognises English spending verbs', () => {
    expect(utteranceStatesDirection('I spent 200 on petrol')).toBe(true);
    expect(utteranceStatesDirection('paid 1200 for electricity')).toBe(true);
  });

  it('recognises code-switched verbs', () => {
    expect(utteranceStatesDirection('200 ruba kuduthen')).toBe(true);
    expect(utteranceStatesDirection('3000 anuppunen')).toBe(true);
  });

  it('recognises income verbs', () => {
    expect(utteranceStatesDirection('received 50000 as salary')).toBe(true);
    expect(utteranceStatesDirection('got 5000 from Ramesh')).toBe(true);
  });

  it('returns false for a bare merchant and amount', () => {
    // This is the exact shape the model guessed wrong on.
    expect(utteranceStatesDirection('Amazon 1500')).toBe(false);
    expect(utteranceStatesDirection('Swiggy 240')).toBe(false);
  });

  it('recognises Tamil script spending verbs', () => {
    // Without script forms the guard asked a question on every Tamil
    // utterance, which would defeat a voice-first product for non-English
    // speakers. These are the exact markers that regression covers.
    expect(utteranceStatesDirection('நேற்று மளிகை சாமான் வாங்கினேன் ஐந்நூறு ரூபாய்')).toBe(true);
    expect(utteranceStatesDirection('இருநூறு ரூபாய் பெட்ரோல் போட்டேன்')).toBe(true);
  });

  it('recognises Hindi and Telugu script spending verbs', () => {
    expect(utteranceStatesDirection('मैंने कल 300 रुपये में सब्ज़ी खरीदी')).toBe(true);
    expect(utteranceStatesDirection('నిన్న పాలు కొన్నాను నూరు రూపాయలు')).toBe(true);
  });

  it('treats English money shorthand as a spend', () => {
    expect(utteranceStatesDirection('5k for flight tickets')).toBe(true);
    expect(utteranceStatesDirection('two thousand five hundred rupees for rent')).toBe(true);
  });

  it('does not let a mid-sentence for rescue an ambiguous amount', () => {
    expect(utteranceStatesDirection('Amazon 1500 for headphones')).toBe(false);
  });
});

describe('guardExtraction', () => {
  it('writes a clear expense', () => {
    const decision = guardExtraction({
      utterance: 'I spent 200 on petrol',
      extraction: extraction(),
      today: TODAY,
    });
    expect(decision.action).toBe('write');
  });

  it('refuses a guessed direction when the utterance never stated one', () => {
    // The model says "expense" with confidence. The utterance does not support
    // it, so the guard overrides the model rather than trusting the flag.
    const decision = guardExtraction({
      utterance: 'Amazon 1500',
      extraction: extraction({
        amount: 1500,
        item: null,
        category: 'Shopping',
        merchant: 'Amazon',
        original_transcript: 'Amazon 1500',
      }),
      today: TODAY,
    });
    expect(decision.action).toBe('ask');
    expect((decision as { reason: GuardReason }).reason).toBe('ambiguous_direction');
  });

  it('does not ask for direction on a transfer', () => {
    const decision = guardExtraction({
      utterance: 'moved 5000 from savings to current',
      extraction: extraction({ type: 'transfer', amount: 5000 }),
      today: TODAY,
    });
    expect(decision.action).toBe('write');
  });

  it('asks for the amount when none was stated', () => {
    const decision = guardExtraction({
      utterance: 'I bought groceries at Reliance',
      extraction: extraction({ amount: null, item: 'groceries' }),
      today: TODAY,
    });
    expect(decision.action).toBe('ask');
    expect((decision as { reason: GuardReason }).reason).toBe('missing_amount');
  });

  it('asks before accepting an implausible amount', () => {
    const decision = guardExtraction({
      utterance: 'spent 9000000 on a car',
      extraction: extraction({ amount: 90_00_000 }),
      today: TODAY,
    });
    expect(decision.action).toBe('ask');
    expect((decision as { reason: GuardReason }).reason).toBe('implausible_amount');
  });

  it('asks before accepting a future date', () => {
    const decision = guardExtraction({
      utterance: 'spent 500 on groceries tomorrow',
      extraction: extraction({ amount: 500, date: '2026-12-31' }),
      today: TODAY,
    });
    expect(decision.action).toBe('ask');
    expect((decision as { reason: GuardReason }).reason).toBe('future_date');
  });

  it('rejects a question instead of writing it', () => {
    const decision = guardExtraction({
      utterance: 'How much did I spend this month?',
      extraction: extraction({ is_transaction: false, amount: null, type: null }),
      today: TODAY,
    });
    expect(decision.action).toBe('reject');
  });

  it('warns but still writes when optional fields are missing', () => {
    const decision = guardExtraction({
      utterance: 'spent 200 on petrol',
      extraction: extraction({ currency: null, date: null, category: null }),
      today: TODAY,
    });
    expect(decision.action).toBe('write');
    const warnings = (decision as { warnings: string[] }).warnings;
    expect(warnings).toHaveLength(3);
  });

  it('flags a large amount for read-back', () => {
    const decision = guardExtraction({
      utterance: 'received 50000 as salary',
      extraction: extraction({ type: 'income', amount: 50000, item: 'salary' }),
      today: TODAY,
    });
    expect(decision.action).toBe('write');
    const warnings = (decision as { warnings: string[] }).warnings;
    expect(warnings.some((warning) => warning.includes('Read back'))).toBe(true);
  });

  it('does not flag a small amount for read-back', () => {
    const decision = guardExtraction({
      utterance: `spent ${CONFIRMATION_THRESHOLD - 1} on petrol`,
      extraction: extraction({ amount: CONFIRMATION_THRESHOLD - 1 }),
      today: TODAY,
    });
    const warnings = (decision as { warnings: string[] }).warnings;
    expect(warnings.some((warning) => warning.includes('Read back'))).toBe(false);
  });
});

describe('income read-back', () => {
  it('reads back an income well below the expense threshold', () => {
    // The real defect: "I received 50,000 rupees as salary" posted as 5,000
    // with no read-back, because 5,000 sat under the old 10,000 threshold.
    const decision = guardExtraction({
      utterance: 'I received 5000 rupees as salary',
      extraction: extraction({ type: 'income', amount: 5000, item: 'salary', category: 'Salary' }),
      today: TODAY,
    });
    expect(decision.action).toBe('write');
    const warnings = (decision as { warnings: string[] }).warnings;
    expect(warnings.some((warning) => warning.includes('Read back'))).toBe(true);
  });

  it('does not read back a tiny income', () => {
    const decision = guardExtraction({
      utterance: 'got 50 from Ramesh',
      extraction: extraction({ type: 'income', amount: 50, merchant: 'Ramesh' }),
      today: TODAY,
    });
    const warnings = (decision as { warnings: string[] }).warnings;
    expect(warnings.some((warning) => warning.includes('Read back'))).toBe(false);
  });

  it('keeps the higher threshold for expenses', () => {
    // An expense of 5,000 is unremarkable and the user sees the balance move.
    const decision = guardExtraction({
      utterance: 'spent 5000 on flight tickets',
      extraction: extraction({ amount: 5000, item: 'flight tickets' }),
      today: TODAY,
    });
    const warnings = (decision as { warnings: string[] }).warnings;
    expect(warnings.some((warning) => warning.includes('Read back'))).toBe(false);
  });

  it('income is read back at a lower amount than an expense', () => {
    expect(INCOME_CONFIRMATION_THRESHOLD).toBeLessThan(CONFIRMATION_THRESHOLD);
  });
});

describe('fragmented amount', () => {
  it('asks when the amount is one group of a composed number', () => {
    const decision = guardExtraction({
      utterance: 'భోజనానికి వెయ్యి ఐదు వందల రూపాయలు',
      extraction: extraction({ amount: 1000, item: 'dinner', category: 'Food' }),
      today: TODAY,
    });
    expect(decision.action).toBe('ask');
    expect((decision as { reason: string }).reason).toBe('fragmented_amount');
  });

  it('names the full number in the question', () => {
    const decision = guardExtraction({
      utterance: 'two thousand five hundred rupees for rent',
      extraction: extraction({ amount: 2000, item: 'rent', category: 'Others' }),
      today: TODAY,
    });
    expect((decision as { question: string }).question).toContain('2,500');
  });

  it('writes the full number', () => {
    const decision = guardExtraction({
      utterance: 'two thousand five hundred rupees for rent',
      extraction: extraction({ amount: 2500, item: 'rent', category: 'Others' }),
      today: TODAY,
    });
    expect(decision.action).toBe('write');
  });
});

describe('unverifiable amount', () => {
  it('asks when the transcript has a rupee word but no number at all', () => {
    // The street recording. ஆயிரம் (thousand) was recognised as ஆயரும், which is
    // not a word, so the transcript names rupees and carries no figure. The
    // extractor returned 6, the support check found nothing to contradict and
    // passed it, and 6 rupees of medicine would have been written.
    const decision = guardExtraction({
      utterance: 'ஆயரும் ரூபாய் மருந்து வாங்கினேன்',
      extraction: extraction({
        amount: 6,
        item: 'medicine',
        category: 'Health',
        original_transcript: 'ஆயரும் ரூபாய் மருந்து வாங்கினேன்',
      }),
      today: TODAY,
    });
    expect(decision.action).toBe('ask');
    expect((decision as { reason: GuardReason }).reason).toBe('unverifiable_amount');
  });

  it('does not fire when the transcript does carry a number', () => {
    // The rule must not swallow the ordinary path, where the amount is supported.
    const decision = guardExtraction({
      utterance: 'spent 200 on petrol',
      extraction: extraction({ amount: 200 }),
      today: TODAY,
    });
    expect(decision.action).toBe('write');
  });

  it('leaves the numberless case to missing_amount', () => {
    // amount null means the extractor admitted it did not know. That is a
    // different failure from inventing a figure, and it has its own question.
    const decision = guardExtraction({
      utterance: 'I bought some medicine',
      extraction: extraction({ amount: null, item: 'medicine', category: 'Health' }),
      today: TODAY,
    });
    expect((decision as { reason: GuardReason }).reason).toBe('missing_amount');
  });
});

describe('buildConfirmationUtterance', () => {
  it('reads the amount and payee back', () => {
    const line = buildConfirmationUtterance(
      extraction({ amount: 450, merchant: 'Saravana Stores', item: 'vegetables' })
    );
    expect(line).toContain('₹450');
    expect(line).toContain('Saravana Stores');
    expect(line).toContain('undo');
  });

  it('falls back to the item when there is no merchant', () => {
    const line = buildConfirmationUtterance(extraction({ merchant: null, item: 'petrol' }));
    expect(line).toContain('petrol');
  });

  it('says received for income', () => {
    const line = buildConfirmationUtterance(extraction({ type: 'income', amount: 5000 }));
    expect(line.startsWith('Received')).toBe(true);
  });
});

describe('voiceExtractionSchema', () => {
  it('accepts the shape the guard expects', () => {
    expect(voiceExtractionSchema.safeParse(extraction()).success).toBe(true);
  });

  it('rejects a value outside the category enum contract', () => {
    // Category is a free string on purpose (labels are supplied per request),
    // but the language and payment method enums must be closed.
    const result = voiceExtractionSchema.safeParse(
      extraction({ language: 'klingon' as VoiceExtraction['language'] })
    );
    expect(result.success).toBe(false);
  });
});

describe('malformed comma grouping', () => {
  it('asks instead of writing when the transcript lost a digit', () => {
    const decision = guardExtraction({
      utterance: 'STFC home loan EMI 22,00 debated.',
      extraction: extraction({ amount: 2200, item: 'home loan EMI', category: 'EMI' }),
      today: TODAY,
    });

    expect(decision.action).toBe('ask');
    expect((decision as { reason: GuardReason }).reason).toBe('malformed_grouping');
  });

  it('asks on a short income as well, where a silent error is worst', () => {
    const decision = guardExtraction({
      utterance: 'I got 5,00 rupees from Ramesh.',
      extraction: extraction({ type: 'income', amount: 500, category: 'Other' }),
      today: TODAY,
    });

    expect(decision.action).toBe('ask');
    expect((decision as { reason: GuardReason }).reason).toBe('malformed_grouping');
  });

  it('leaves a correctly grouped number alone', () => {
    const decision = guardExtraction({
      utterance: 'I paid 1,200 rupees for petrol.',
      extraction: extraction({ amount: 1200 }),
      today: TODAY,
    });

    expect(decision.action).toBe('write');
  });
});

describe('direction markers the recogniser actually emits', () => {
  it('accepts பண்ணேன் as a spend', () => {
    expect(utteranceStatesDirection('எலெகடரி பில்லுக்கு ஆயிரத்த நூறு ரூபாய பே பண்ணேன்')).toBe(true);
  });

  it('accepts செலவாட்சி as a spend', () => {
    expect(utteranceStatesDirection('திராசரிக்கு எட்நூறு ரூபா செலவாட்சி')).toBe(true);
  });
});
