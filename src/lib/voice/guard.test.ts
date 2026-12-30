import { describe, expect, it } from 'vitest';

import {
  CONFIRMATION_THRESHOLD,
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
