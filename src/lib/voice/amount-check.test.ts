import { describe, expect, it } from 'vitest';

import {
  amountIsNumberFragment,
  checkAmountSupported,
  hasMalformedGrouping,
  numberParts,
  spokenNumbers,
} from './amount-check';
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

describe('numberParts', () => {
  it('lists a composed total before its parts', () => {
    // వెయ్యి (1000) and ఐదు వందల (500) are separate tokens, so this is a
    // composed number with real parts. This is the Telugu line that produced
    // 100 in the earlier recording.
    const parts = numberParts('భోజనానికి వెయ్యి ఐదు వందల రూపాయలు');
    expect(parts[0]).toBe(1500);
    expect(parts).toContain(1000);
    expect(parts).toContain(500);
  });

  it('treats a single-word Tamil compound as one number', () => {
    // ஆயிரத்து ஐந்நூறு is one word for 1500. There is nothing to fragment, and
    // the plain support check is what rejects a wrong amount here.
    expect(numberParts('ஆயிரத்து ஐந்நூறு ரூபாய்')).toEqual([1500]);
  });

  it('does not decompose a single number word', () => {
    // "200 rupees" is just 200. There is nothing to fragment.
    expect(numberParts('இருநூறு ரூபாய்')).toEqual([200]);
  });

  it('decomposes an English composed number into its groups', () => {
    const parts = numberParts('two thousand five hundred rupees for rent');
    expect(parts[0]).toBe(2500);
    // "two thousand" is a group worth 2000 and "five hundred" a group worth
    // 500. Either is a plausible fragment for an extractor to latch onto.
    expect(parts).toContain(2000);
    expect(parts).toContain(500);
  });
});

describe('amountIsNumberFragment', () => {
  it('catches a fragment of a composed number', () => {
    // 1,500 spoken as two words. Extracting 1000 is taking the first half.
    expect(amountIsNumberFragment(1000, 'భోజనానికి వెయ్యి ఐదు వందల రూపాయలు')).toBe(true);
    expect(amountIsNumberFragment(500, 'భోజనానికి వెయ్యి ఐదు వందల రూపాయలు')).toBe(true);
  });

  it('accepts the composed total', () => {
    expect(amountIsNumberFragment(1500, 'భోజనానికి వెయ్యి ఐదు వందల రూపాయలు')).toBe(false);
  });

  it('accepts a plain amount that is not a fragment', () => {
    // "100 for milk" is the whole number, not a piece of a larger one.
    expect(amountIsNumberFragment(100, 'நூறு ரூபாய் பால் வாங்கினேன்')).toBe(false);
  });

  it('does not fire when the utterance has a single number', () => {
    expect(amountIsNumberFragment(200, 'இருநூறு ரூபாய் பெட்ரோல் போட்டேன்')).toBe(false);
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

/**
 * The tinyasr run over the recording pack produced three numbers that lost a
 * digit and kept their comma: "22,000" heard as "22,00", "12,000" as "12,00",
 * "5,000" as "5,00". All three parsed cleanly as 2,200, 1,200 and 500 and would
 * have posted ten times low.
 */
describe('hasMalformedGrouping', () => {
  it('flags a trailing group that is not three digits', () => {
    expect(hasMalformedGrouping('STFC home loan EMI 22,00 debated.')).toBe(true);
    expect(hasMalformedGrouping('Spend 12,00 rupees on baby diapers.')).toBe(true);
    expect(hasMalformedGrouping('I got 5,00 rupees from Ramesh.')).toBe(true);
  });

  it('accepts well-formed Western grouping', () => {
    expect(hasMalformedGrouping('I paid 1,200 rupees for petrol.')).toBe(false);
    expect(hasMalformedGrouping('Spent 12,000 rupees on baby diapers.')).toBe(false);
    expect(hasMalformedGrouping('HDFC home loan EMI 22,000 debited.')).toBe(false);
  });

  it('accepts well-formed Indian grouping', () => {
    expect(hasMalformedGrouping('spent 1,50,000 on a plot')).toBe(false);
    expect(hasMalformedGrouping('paid 2,50,00,000 for the flat')).toBe(false);
  });

  it('does not fire on a number with no comma at all', () => {
    // 2200 with no separator is just 2200. There is nothing to see.
    expect(hasMalformedGrouping('spent 2200 on rent')).toBe(false);
  });

  it('does not fire on Tamil or English text with no digits', () => {
    expect(hasMalformedGrouping('மூவாயிரம் ரூபாய் வீட்டு வாடகை கொடுத்தேன்')).toBe(false);
  });
});

/**
 * The lexicon was written from the recording pack's own word forms, which is
 * circular: it only knew the spellings the prompt author used. Run against
 * IndicConformer's Tamil model, six of nineteen clips came back with a numeral
 * the lexicon did not have, so `spokenNumbers` reported no number and the guard
 * refused a transaction it had extracted correctly.
 */
describe('Tamil numeral spellings a real recogniser returns', () => {
  it('reads the degraded form of 500', () => {
    expect(spokenNumbers('ஐநூறு ரூபாய் காய்கறி வாங்கினேன்').map((n) => n.value)).toContain(500);
  });

  it('reads the retroflex form of 800', () => {
    expect(spokenNumbers('திராசரிக்கு எட்நூறு ரூபா செலவாட்சி').map((n) => n.value)).toContain(800);
  });

  it('reads 60 and 90, which were absent entirely', () => {
    expect(spokenNumbers('ஆட்டோவுக்கு அறுபது ரூபாய் கொடுத்தேன்').map((n) => n.value)).toContain(60);
    expect(spokenNumbers('டயப்பருக்கு தொண்ணூறு ரூபாய் செலவு').map((n) => n.value)).toContain(90);
  });

  it('reads the spoken compound forms of 150 and 250', () => {
    expect(spokenNumbers('லஞ்சுக்கு நூத்தம்பது ரூபா').map((n) => n.value)).toContain(150);
    expect(
      spokenNumbers('பெட்ரோலுக்கு இரநூத்தம்பது ரூபாய் போட்டேன்').map((n) => n.value)
    ).toContain(250);
  });

  it('reads 5000 as the recogniser spells it', () => {
    expect(spokenNumbers('ரமேஷ் கிட்ட அஞ்சரை ரூபா வாங்கினேன்').map((n) => n.value)).toContain(5000);
  });

  it('still reads the compound total, not only the variant', () => {
    // "one thousand five hundred" must stay 1500 and not become 1100.
    expect(spokenNumbers('ஆயிரத்து ஐநூறு ரூபாய்').map((n) => n.value)).toContain(1500);
  });

  /**
   * The inflected forms, which the README listed as handled while the lexicon did
   * not have them. Found by checking the claim against the code.
   *
   * `ஆயிரத்த` is the form that appears in compounds and before a noun; the
   * citation form `ஆயிரம்` was the only one present, so `ஆயிரத்த ரூபாய்`
   * tokenised to nothing and a plain thousand became invisible to the guard.
   */
  it('reads the bare inflected form of 1000', () => {
    expect(spokenNumbers('ஆயிரத்த ரூபாய் கொடுத்தேன்').map((n) => n.value)).toContain(1000);
  });

  it('reads the inflected compound form of 100', () => {
    expect(spokenNumbers('நூற்று ஐம்பது ரூபாய்').map((n) => n.value)).toContain(150);
  });

  it('reads "a thousand, a hundred" as 1100 and not as 100000', () => {
    /**
     * r-tan-06. ஆயிரத்த is a scale, and the composer multiplies a scale by the
     * number after it, so this composed to 100000 - worse than the 100 it read as
     * before, and both are wrong. It is a compound phrase, handled as one.
     */
    expect(spokenNumbers('ஆயிரத்த நூறு ரூபாய்').map((n) => n.value)).toContain(1100);
    expect(spokenNumbers('ஆயிரத்த நூறு ரூபாய்').map((n) => n.value)).not.toContain(100_000);
  });
});
