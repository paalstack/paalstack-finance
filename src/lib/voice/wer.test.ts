import { describe, expect, it } from 'vitest';

import { maskedWordErrorRate, numberSurvives, summariseWer, wordErrorRate } from './wer';

/**
 * WER is the half of the voice metric that says whether the machine heard the
 * right words. It must be strict enough to catch a misheard number, because a
 * number is the one token that moves someone's balance.
 */
describe('wordErrorRate', () => {
  it('scores an identical sentence at zero', () => {
    const result = wordErrorRate('I spent 200 on petrol', 'I spent 200 on petrol');
    expect(result.wer).toBe(0);
    expect(result.exact).toBe(true);
  });

  it('ignores case and punctuation but nothing else', () => {
    expect(wordErrorRate('I spent 200 rupees.', 'i spent 200 rupees').wer).toBe(0);
  });

  it('counts one substitution as one error', () => {
    // Five reference words, one wrong.
    const result = wordErrorRate('I spent 200 on petrol', 'I spend 200 on petrol');
    expect(result.referenceWords).toBe(5);
    expect(result.errors).toBe(1);
    expect(result.wer).toBeCloseTo(0.2, 5);
  });

  it('punishes a misheard number even though it is one word', () => {
    // The case that matters: "500" heard as "5000" is WER 0.2, which looks
    // survivable, and is a ten-times-wrong balance.
    const result = wordErrorRate('spent 500 on groceries', 'spent 5000 on groceries');
    expect(result.errors).toBe(1);
    expect(numberSurvives('spent 500 on groceries', 'spent 5000 on groceries')).toBe(false);
  });

  it('handles a completely wrong hypothesis', () => {
    const result = wordErrorRate('one two three four', 'five six seven eight');
    expect(result.wer).toBe(1);
  });

  it('can exceed one when the hypothesis is far too long', () => {
    const result = wordErrorRate('hello', 'hello there this is far too many words');
    expect(result.wer).toBeGreaterThan(1);
  });

  it('treats an empty reference and empty hypothesis as perfect', () => {
    expect(wordErrorRate('', '').wer).toBe(0);
  });

  it('treats speech against an empty reference as total failure', () => {
    expect(wordErrorRate('', 'something was said').wer).toBe(1);
  });

  it('keeps non-Latin script words intact', () => {
    const tamil = 'நேற்று மளிகை சாமான் வாங்கினேன் ஐந்நூறு ரூபாய்';
    expect(wordErrorRate(tamil, tamil).wer).toBe(0);
    // One wrong word out of six.
    const misheard = 'நேற்று மழுகை சாமான் வாங்கினேன் ஐந்நூறு ரூபாய்';
    expect(wordErrorRate(tamil, misheard).errors).toBe(1);
  });
});

describe('maskedWordErrorRate', () => {
  it('removes a thousands-separator formatting difference', () => {
    // "1,200" splits into two tokens once punctuation becomes whitespace, so
    // raw WER charges for a comma. Masked WER does not.
    const said = 'spent 1,200 on rent';
    const heard = 'spent 1200 on rent';
    expect(maskedWordErrorRate(said, heard)).toBe(0);
    expect(wordErrorRate(said, heard).wer).toBeGreaterThan(0);
  });

  it('does NOT rescue a number word transcribed as digits', () => {
    // A Tamil number word against digits is a real substitution, not a
    // formatting difference. Asserting otherwise would hide a genuine
    // recognition gap behind a metric that looks kinder.
    const said = 'நேற்று மளிகை சாமான் வாங்கினேன் ஐந்நூறு ரூபாய்';
    const heard = 'நேற்று மளிகை சாமான் வாங்கினேன் 500 ரூபாய்';
    expect(maskedWordErrorRate(said, heard)).toBeGreaterThan(0);
  });
});

describe('numberSurvives', () => {
  it('passes when every spoken number appears', () => {
    expect(numberSurvives('spent 1,200 on rent', 'spent 1200 on rent')).toBe(true);
  });

  it('fails when a number is missing', () => {
    expect(numberSurvives('spent 1,200 on rent', 'spent on rent')).toBe(false);
  });

  it('passes when the reference has no numbers', () => {
    expect(numberSurvives('bought groceries', 'bought groceries')).toBe(true);
  });
});

describe('summariseWer', () => {
  it('reports mean, median and the worst offenders', () => {
    const summary = summariseWer([
      { id: 'a', reference: 'one two three', hypothesis: 'one two three' },
      { id: 'b', reference: 'one two three', hypothesis: 'one two' },
      { id: 'c', reference: 'one two three', hypothesis: 'x y z' },
    ]);

    expect(summary.files).toBe(3);
    expect(summary.exactMatches).toBe(1);
    expect(summary.meanWer).toBeCloseTo((0 + 1 / 3 + 1) / 3, 5);
    expect(summary.worst[0]?.id).toBe('c');
  });

  it('handles an empty run without dividing by zero', () => {
    const summary = summariseWer([]);
    expect(summary.files).toBe(0);
    expect(summary.meanWer).toBe(0);
  });
});

/**
 * A recogniser that writes the amount as a word is not a recogniser that lost
 * the amount. IndicConformer returns Tamil numerals; the metric used to score
 * every one of them as a missing number.
 */
describe('numberSurvives across numeral forms', () => {
  it('accepts a Tamil number word for the spoken amount', () => {
    expect(
      numberSurvives('Petrol 250 ruba poten', 'பெட்ரோலுக்கு இரநூத்தம்பது ரூபாய் போட்டேன்')
    ).toBe(true);
  });

  it('rejects 90 when 900 was spoken, even in the same script', () => {
    // தொண்ணூறு is ninety. The first version of this test asserted the
    // opposite, because the extractor had returned 900 from a transcript that
    // says 90 and the output was read as if it were the transcript.
    expect(numberSurvives('Diapers ku 900 ruba selavu', 'டயப்பருக்கு தொண்ணூறு ரூபாய் செலவு')).toBe(
      false
    );
  });

  it('accepts 900 written as தொள்ளாயிரம்', () => {
    expect(
      numberSurvives('Diapers ku 900 ruba selavu', 'டயப்பருக்கு தொள்ளாயிரம் ரூபாய் செலவு')
    ).toBe(true);
  });

  it('still rejects the wrong amount in the wrong form', () => {
    // 90 is not 900, whether it arrives as digits or as a word.
    expect(
      numberSurvives('Diapers ku 900 ruba selavu', 'டயப்பருக்கு தொண்ணூறு ரூபாய் செலவு 90')
    ).toBe(false);
  });

  it('still rejects a digit that moved', () => {
    expect(numberSurvives('spent 12000 on diapers', 'spend 1200 on diapers')).toBe(false);
  });
});
