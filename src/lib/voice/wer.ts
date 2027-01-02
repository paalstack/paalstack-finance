import { spokenNumbers } from './amount-check';
import { romanize } from './transliterate';

/**
 * Word error rate, for measuring the recogniser.
 *
 * Kept separate from the extraction scorer because the two numbers answer
 * different questions and must never be merged:
 *
 *   WER          did the machine hear the right words?
 *   extraction   given the right words, did it get the transaction right?
 *
 * A single "voice accuracy" figure hides which half to fix. If WER is 8% the
 * extractor is the problem. If WER is 35% no amount of prompt engineering
 * helps, and the answer is a better speech model or a constrained grammar.
 *
 * Normalisation before comparison is deliberately conservative: case, and
 * punctuation, and nothing else. Stripping more (number words, currency
 * markers) would hide real recognition failures, which is the thing being
 * measured.
 */

/**
 * Normalises to comparable tokens.
 *
 * `phonetic` romanises every supported script first, which is what makes a
 * correct transcription in a different script score as correct. Without it the
 * first real recording scored 271% WER on a line that was heard perfectly,
 * because Latin Tanglish was compared against Tamil characters.
 */
const normalise = (text: string, phonetic: boolean): string[] => {
  const base = phonetic ? romanize(text) : text.toLowerCase();
  return (
    base
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      // Keep letters and digits from any script, plus spaces. Punctuation and
      // currency symbols are formatting, not words.
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .split(' ')
      .filter(Boolean)
  );
};

/** Levenshtein distance over token arrays. */
const editDistance = (reference: string[], hypothesis: string[]): number => {
  const rows = reference.length + 1;
  const cols = hypothesis.length + 1;
  // Two rolling rows is enough and keeps this O(min) in memory.
  let previous = Array.from({ length: cols }, (_, index) => index);

  for (let row = 1; row < rows; row += 1) {
    const current = new Array<number>(cols);
    current[0] = row;
    for (let col = 1; col < cols; col += 1) {
      const substitution =
        (previous[col - 1] ?? 0) + (reference[row - 1] === hypothesis[col - 1] ? 0 : 1);
      const deletion = (previous[col] ?? 0) + 1;
      const insertion = (current[col - 1] ?? 0) + 1;
      current[col] = Math.min(substitution, deletion, insertion);
    }
    previous = current;
  }

  return previous[cols - 1] ?? 0;
};

export type WerResult = {
  referenceWords: number;
  errors: number;
  /** Errors / reference words. Can exceed 1 when the hypothesis is far too long. */
  wer: number;
  /** True when every word matched exactly. */
  exact: boolean;
};

/**
 * @param phonetic romanise before comparing. Defaults to true, because the
 *   common failure of a multilingual recogniser is writing the right words in a
 *   different script, and scoring that as a recognition error is simply wrong.
 */
export const wordErrorRate = (
  reference: string,
  hypothesis: string,
  phonetic = true
): WerResult => {
  const ref = normalise(reference, phonetic);
  const hyp = normalise(hypothesis, phonetic);

  // An empty reference has no meaningful denominator. Treat a correct empty
  // hypothesis as perfect and anything else as a total failure, rather than
  // dividing by zero and producing Infinity.
  if (ref.length === 0) {
    return {
      referenceWords: 0,
      errors: hyp.length,
      wer: hyp.length === 0 ? 0 : 1,
      exact: hyp.length === 0,
    };
  }

  const errors = editDistance(ref, hyp);
  return {
    referenceWords: ref.length,
    errors,
    wer: errors / ref.length,
    exact: errors === 0,
  };
};

/**
 * A number is the single field that must survive recognition intact. "500"
 * heard as "5000" is one word wrong in a seven-word sentence (WER 14%, sounds
 * fine) and a ten-times-wrong balance. Counting digit mismatches separately is
 * the difference between a metric that flatters and one that warns.
 */
export const numberSurvives = (reference: string, hypothesis: string): boolean => {
  const digits = (text: string): string[] =>
    (text.match(/\d[\d,]*/g) ?? []).map((value) => value.replace(/,/g, ''));
  const ref = digits(reference);
  if (ref.length === 0) return true;
  const hyp = digits(hypothesis);

  /**
   * A recogniser that writes amounts as words has not lost them.
   *
   * This compared digit strings only, which quietly penalises exactly the
   * model that handles Indian numbers best. IndicConformer returns
   * "இரநூத்தம்பது" for 250 where Whisper returns "250", and every one of those
   * scored as a lost number: 10/19 on the Tamil batch against a true 15/19.
   *
   * The lexicon in `amount-check.ts` already knows those words, because the
   * guard needs them to verify an amount. Reusing it here means the metric and
   * the guard agree on what "the number survived" means.
   */
  const spoken = spokenNumbers(hypothesis).map((entry) => entry.value);
  const TOLERANCE = 0.01;

  return ref.every(
    (value) =>
      hyp.includes(value) || spoken.some((heard) => Math.abs(heard - Number(value)) <= TOLERANCE)
  );
};

/**
 * WER with every numeric token collapsed to one placeholder on both sides.
 *
 * This removes *formatting* differences only: "1,200" against "1200", or
 * "500" against "500.00". It does NOT rescue a number word spoken in Tamil and
 * transcribed as digits ("ஐந்நூறு" -> "500"), because that is a genuine
 * substitution of one token for another and masking cannot tell it apart from
 * a misheard word.
 *
 * Reporting both is still worth it: a large gap between raw and masked WER
 * means the transcriber is rewriting numbers into a different form, which is
 * harmless for extraction, while a small gap with high raw WER means words are
 * genuinely being lost.
 */
export const maskedWordErrorRate = (reference: string, hypothesis: string): number => {
  const mask = (text: string): string => text.replace(/\d[\d,]*/g, '<n>');
  return wordErrorRate(mask(reference), mask(hypothesis)).wer;
};

/** The same comparison without romanisation, to show what the script did. */
export const literalWordErrorRate = (reference: string, hypothesis: string): number =>
  wordErrorRate(reference, hypothesis, false).wer;

export type WerSummary = {
  files: number;
  meanWer: number;
  meanMaskedWer: number;
  /** Mean WER if scripts are compared literally; the gap is script, not sound. */
  meanLiteralWer: number;
  medianWer: number;
  exactMatches: number;
  /** Files where every number spoken was heard correctly. */
  numbersIntact: number;
  worst: { id: string; wer: number; reference: string; hypothesis: string }[];
};

export const summariseWer = (
  rows: { id: string; reference: string; hypothesis: string }[]
): WerSummary => {
  if (rows.length === 0) {
    return {
      files: 0,
      meanWer: 0,
      meanMaskedWer: 0,
      meanLiteralWer: 0,
      medianWer: 0,
      exactMatches: 0,
      numbersIntact: 0,
      worst: [],
    };
  }

  const scored = rows.map((row) => {
    const result = wordErrorRate(row.reference, row.hypothesis);
    return { ...row, ...result, numbersIntact: numberSurvives(row.reference, row.hypothesis) };
  });

  const wers = scored.map((row) => row.wer).sort((a, b) => a - b);
  const middle = Math.floor(wers.length / 2);
  const lower = wers[middle - 1] ?? 0;
  const upper = wers[middle] ?? 0;
  const median = wers.length % 2 === 0 ? (lower + upper) / 2 : upper;

  return {
    files: scored.length,
    meanWer: scored.reduce((total, row) => total + row.wer, 0) / scored.length,
    meanMaskedWer:
      scored.reduce((total, row) => total + maskedWordErrorRate(row.reference, row.hypothesis), 0) /
      scored.length,
    meanLiteralWer:
      scored.reduce(
        (total, row) => total + literalWordErrorRate(row.reference, row.hypothesis),
        0
      ) / scored.length,
    medianWer: median,
    exactMatches: scored.filter((row) => row.exact).length,
    numbersIntact: scored.filter((row) => row.numbersIntact).length,
    worst: [...scored]
      .sort((a, b) => b.wer - a.wer)
      .slice(0, 5)
      .map((row) => ({
        id: row.id,
        wer: row.wer,
        reference: row.reference,
        hypothesis: row.hypothesis,
      })),
  };
};
