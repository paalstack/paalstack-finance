import { describe, expect, it } from 'vitest';

import { checkAmountSupported, spokenNumbers } from './amount-check';
import { guardExtraction } from './guard';
import type { VoiceExtraction } from './schema';

const TODAY = '2026-12-30';

/**
 * Every utterance in this file is from the first real recording, or from the
 * recording pack. Each one produced a wrong amount that the guard used to
 * accept, because it only checked that the amount was positive and plausible.
 */
describe('spokenNumbers', () => {
  it('reads plain digits', () => {
    expect(spokenNumbers('I spent 200 rupees on petrol').map((n) => n.value)).toContain(200);
  });

  it('reads Indian digit grouping', () => {
    expect(spokenNumbers('spent 1,50,000 on a plot').map((n) => n.value)).toContain(150000);
  });

  it('reads the k shorthand', () => {
    expect(spokenNumbers('Spent 5k on flight tickets').map((n) => n.value)).toContain(5000);
  });

  it('reads English number words', () => {
    expect(
      spokenNumbers('two thousand five hundred rupees for rent').map((n) => n.value)
    ).toContain(2500);
  });

  it('reads a single Tamil number word', () => {
    // ஐந்நூறு is five hundred as one word.
    const values = spokenNumbers('நேற்று மளிகை சாமான் வாங்கினேன் ஐந்நூறு ரூபாய்').map(
      (n) => n.value
    );
    expect(values).toContain(500);
  });

  it('reads a Tamil scale word with a Tamil number word', () => {
    // இருபத்தைந்தாயிரம் is twenty-five thousand.
    expect(
      spokenNumbers('இருபத்தைந்தாயிரம் ரூபாய் குழந்தை பிறந்த செலவு').map((n) => n.value)
    ).toContain(25000);
  });

  it('reads Hindi fractional words', () => {
    // डेढ़ is one and a half, which in money means 1500 here.
    expect(spokenNumbers('डेढ़ हज़ार रुपये का डिनर').map((n) => n.value)).toContain(1500);
  });

  it('composes a Telugu scale phrase to its total', () => {
    // వెయ్యి ఐదు వందలు is one thousand five hundred. The composed total is
    // what matters: a listener who hears the parts still hears 1500.
    expect(spokenNumbers('భోజనానికి వెయ్యి ఐదు వందల రూపాయలు').map((n) => n.value)).toContain(1500);
  });

  it('reads a Telugu lakh phrase as one and a half lakh', () => {
    // లక్షన్నర is one and a half lakh, spoken as one word. Without the compound
    // entry the composer reads only లక్ష and returns 100000, which is how the
    // real recording produced a salary 50000 short.
    expect(spokenNumbers('జీతం లక్షన్నర రూపాయలు').map((n) => n.value)).toContain(150000);
  });

  it('reads a decimal with a native-script scale word', () => {
    // मुझे 1.5 लाख is the hi-02 case. A Latin-only table plus `\\b` produced
    // [1.5, 100000] and no 150000, so a correct extraction of 150000 looked
    // unsupported and the guard asked a question it should not have asked.
    expect(spokenNumbers('मुझे 1.5 लाख सैलरी मिली').map((n) => n.value)).toEqual([150000]);
  });

  it('reads a decimal with a Latin scale word', () => {
    expect(spokenNumbers('spent 1.5 lakh on rent').map((n) => n.value)).toEqual([150000]);
  });

  it('reads a whole number with a native-script scale word', () => {
    expect(spokenNumbers('15 लाख का घर').map((n) => n.value)).toEqual([1500000]);
  });

  it('does not invent a scale word out of a longer word', () => {
    // "k" inside "tickets" used to compose a phantom 1000, which would have
    // made a wrong amount look supported. The only number here is 5000.
    expect(spokenNumbers('Spent 5k on flight tickets').map((n) => n.value)).toEqual([5000]);
  });

  it('does not read a unit word as a scale word', () => {
    // "15 litres" is not fifteen lakh.
    expect(spokenNumbers('bought 15 litres of milk for 900').map((n) => n.value)).toEqual([
      15, 900,
    ]);
  });

  it('returns nothing for an utterance with no number', () => {
    expect(spokenNumbers('I bought groceries at Reliance')).toHaveLength(0);
  });
});

describe('checkAmountSupported', () => {
  it('accepts an amount the speaker said', () => {
    const result = checkAmountSupported(200, 'I spent 200 rupees on petrol');
    expect(result.supported).toBe(true);
  });

  it('accepts a number word heard as digits', () => {
    // The recogniser writes ஐந்நூறு as 500. Same amount, different form.
    expect(checkAmountSupported(500, 'வாங்கினேன் 500 ரூபாய்').supported).toBe(true);
  });

  it('rejects 100 when the speaker said one thousand five hundred', () => {
    const result = checkAmountSupported(100, 'భోజనానికి వెయ్యి ఐదు వందల రూపాయలు');
    expect(result.supported).toBe(false);
  });

  it('rejects 1000 when the speaker said one and a half thousand', () => {
    const result = checkAmountSupported(1000, 'डेढ़ हज़ार रुपये का डिनर');
    expect(result.supported).toBe(false);
  });

  it('rejects 100000 when the speaker said one and a half lakh', () => {
    const result = checkAmountSupported(100000, 'జీతం లక్షన్నర రూపాయలు');
    expect(result.supported).toBe(false);
  });

  it('accepts when the utterance has no number to compare against', () => {
    // Failing open here is deliberate: the missing-amount rule owns this case,
    // and blocking on "I could not find a number" would be wrong when the
    // number was simply expressed in a form the lexicon does not know.
    expect(checkAmountSupported(500, 'bought something').supported).toBe(true);
  });

  it('reports what it did hear, for the question', () => {
    const result = checkAmountSupported(100, 'వెయ్యి ఐదు వందల రూపాయలు');
    if (result.supported) throw new Error('expected an unsupported amount');
    expect(result.heard.map((entry) => entry.value)).toContain(1500);
  });
});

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

describe('guardExtraction with the amount check', () => {
  it('asks instead of writing an amount the speaker never said', () => {
    const decision = guardExtraction({
      utterance: 'భోజనానికి వెయ్యి ఐదు వందల రూపాయలు',
      extraction: extraction({ amount: 100, item: 'cooking oil', category: 'Groceries' }),
      today: TODAY,
    });
    expect(decision.action).toBe('ask');
    expect((decision as { reason: string }).reason).toBe('unsupported_amount');
  });

  it('names the amount it did hear in the question', () => {
    const decision = guardExtraction({
      utterance: 'डेढ़ हज़ार रुपये का डिनर',
      extraction: extraction({ amount: 1000, item: 'dinner', category: 'Food' }),
      today: TODAY,
    });
    expect(decision.action).toBe('ask');
    expect((decision as { reason: string }).reason).toBe('unsupported_amount');
    const question = (decision as { question: string }).question;
    expect(question).toContain('1,500');
  });

  it('asks before writing a fractional amount nobody said paise for', () => {
    // The recogniser turned a salary of 45,000 into "45.5". A silent fraction
    // is a lost digit, not a precise price.
    const decision = guardExtraction({
      utterance: 'சேலரி 45.5 ரூபா வந்தது',
      extraction: extraction({ type: 'income', amount: 45.5, item: 'salary' }),
      today: TODAY,
    });
    expect(decision.action).toBe('ask');
    expect((decision as { reason: string }).reason).toBe('fractional_amount');
    // The question offers the plausible whole number, so one word confirms it.
    expect((decision as { question: string }).question).toContain('46');
  });

  it('allows a fraction when paise were actually mentioned', () => {
    const decision = guardExtraction({
      utterance: 'spent 45 rupees 50 paise on milk',
      extraction: extraction({ amount: 45.5, item: 'milk' }),
      today: TODAY,
    });
    expect(decision.action).toBe('write');
  });

  it('still writes an amount that matches', () => {
    const decision = guardExtraction({
      utterance: 'I spent 200 rupees on petrol',
      extraction: extraction({ amount: 200 }),
      today: TODAY,
    });
    expect(decision.action).toBe('write');
  });

  it('does not block a line where the number was said as a word', () => {
    const decision = guardExtraction({
      utterance: 'நேற்று மளிகை சாமான் வாங்கினேன் ஐந்நூறு ரூபாய்',
      extraction: extraction({ amount: 500, language: 'ta', item: 'groceries' }),
      today: TODAY,
    });
    expect(decision.action).toBe('write');
  });
});
