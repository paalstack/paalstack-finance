import {
  criticalVoiceFields,
  voiceExtractionSchema,
  type CriticalVoiceField,
  type VoiceExtraction,
} from './schema';

/**
 * Scoring for the voice extraction eval.
 *
 * The point of this file is to produce one number that decides whether the
 * product is viable: the share of utterances where every critical field is
 * correct. Everything else is diagnostic detail for fixing the misses.
 *
 * Design choices that matter:
 *
 * - Amount is compared with a one-paisa tolerance. "five hundred" and "500"
 *   are the same answer; 500 and 5000 are not, and a ₹4,500 error on a ₹5,000
 *   salary is exactly the failure that destroys trust in a ledger.
 * - Merchant and item are compared leniently (case, punctuation, one containing
 *   the other). They are not critical, and a strict match would bury the real
 *   signal under noise about "Petrol Pump" versus "petrol pump".
 * - A wrong `needs_clarification` is scored separately and also fails the
 *   utterance, because inventing a missing field is the one error the PRD
 *   forbids outright.
 */

export type VoiceEvalCase = {
  id: string;
  /** What the user said, exactly. */
  utterance: string;
  /** The reference date the utterance is resolved against, YYYY-MM-DD. */
  referenceDate: string;
  /** The correct extraction, hand-labelled. */
  expected: VoiceExtraction;
  /** Optional note about what this case is probing. */
  note?: string;
};

export type FieldOutcome = 'hit' | 'miss' | 'false-fill';

export type ScoredCase = {
  id: string;
  /** False when the extractor did not return schema-valid JSON at all. */
  parsed: boolean;
  parseError?: string;
  fields: Record<string, FieldOutcome>;
  /** Every critical field hit, and clarification handled correctly. */
  usable: boolean;
  /** Fields the extractor invented where the reference had none. */
  hallucinated: string[];
  actual?: VoiceExtraction;
  /**
   * True when the provider never returned a payload. Such a case is not a
   * measurement of the model, so it is excluded from the score rather than
   * counted as a miss.
   */
  errored?: boolean;
  /** The provider's message, kept so a run can be diagnosed after the fact. */
  error?: string;
};

const AMOUNT_TOLERANCE = 0.01;

const normaliseText = (value: string): string =>
  value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\p{Script=Tamil}\p{Script=Devanagari}\p{Script=Telugu}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Lenient comparison for free-text fields: exact, or one contains the other. */
const textMatches = (expected: string | null, actual: string | null): boolean => {
  if (expected === null && actual === null) return true;
  if (expected === null || actual === null) return false;
  const a = normaliseText(expected);
  const b = normaliseText(actual);
  if (!a || !b) return a === b;
  return a === b || a.includes(b) || b.includes(a);
};

const amountsMatch = (expected: number | null, actual: number | null): boolean => {
  if (expected === null && actual === null) return true;
  if (expected === null || actual === null) return false;
  return Math.abs(expected - actual) <= AMOUNT_TOLERANCE;
};

const valuesMatch = (expected: unknown, actual: unknown): boolean => {
  if (expected === null && actual === null) return true;
  return expected === actual;
};

const compareField = (
  field: string,
  expected: VoiceExtraction,
  actual: VoiceExtraction
): FieldOutcome => {
  const exp = expected[field as keyof VoiceExtraction];
  const act = actual[field as keyof VoiceExtraction];

  const equal = (() => {
    switch (field) {
      case 'amount':
        return amountsMatch(expected.amount, actual.amount);
      case 'merchant':
        return textMatches(expected.merchant, actual.merchant);
      case 'item':
        return textMatches(expected.item, actual.item);
      case 'category':
        return textMatches(expected.category, actual.category);
      case 'normalised_text':
        return textMatches(expected.normalised_text, actual.normalised_text);
      case 'original_transcript':
        return textMatches(expected.original_transcript, actual.original_transcript);
      case 'clarification_question':
        // Only the presence of a question matters; the wording is the model's.
        return (
          (expected.clarification_question === null) === (actual.clarification_question === null)
        );
      default:
        return valuesMatch(exp, act);
    }
  })();

  if (equal) return 'hit';
  // The reference said "not stated" and the extractor produced a value anyway.
  if (exp === null && act !== null && act !== undefined) return 'false-fill';
  return 'miss';
};

/** Fields compared on every case. */
const scoredFields = [
  'is_transaction',
  'needs_clarification',
  'language',
  'type',
  'amount',
  'currency',
  'date',
  'merchant',
  'item',
  'payment_method',
  'category',
] as const;

export const scoreCase = (testCase: VoiceEvalCase, raw: unknown): ScoredCase => {
  const parsed = voiceExtractionSchema.safeParse(raw);

  if (!parsed.success) {
    return {
      id: testCase.id,
      parsed: false,
      parseError: parsed.error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; '),
      fields: Object.fromEntries(scoredFields.map((field) => [field, 'miss'])),
      usable: false,
      hallucinated: [],
    };
  }

  const actual = parsed.data;
  const fields: Record<string, FieldOutcome> = Object.fromEntries(
    scoredFields.map((field) => [field, compareField(field, testCase.expected, actual)])
  );

  const hallucinated = scoredFields.filter((field) => fields[field] === 'false-fill');

  // A case is usable when the classification is right, every critical field is
  // right, and the clarification decision is right. A false-fill on a critical
  // field is already a miss, so it fails here too.
  const criticalOk = criticalVoiceFields.every(
    (field: CriticalVoiceField) => fields[field] === 'hit'
  );
  const classificationOk = fields.is_transaction === 'hit';
  const clarificationOk = fields.needs_clarification === 'hit';
  // A non-transaction utterance has no critical fields to get right.
  const usable = testCase.expected.is_transaction
    ? criticalOk && classificationOk && clarificationOk
    : classificationOk && clarificationOk;

  return { id: testCase.id, parsed: true, fields, usable, hallucinated, actual };
};

export type FieldScore = { field: string; hits: number; total: number; accuracy: number };

export type LanguageScore = {
  /** The `expected.language` value: en, ta, mixed, hi, te. */
  language: string;
  cases: number;
  usable: number;
  usableRate: number;
  /** Cases where the amount was exactly right, since a wrong amount is the expensive failure. */
  amountCorrect: number;
  headline: string;
};

/**
 * Splits the score by spoken language.
 *
 * A single blended number is misleading once more than one language is in the
 * set: English cases are easier than code-switched Tamil, so a good English run
 * pulls the average up and hides a Tamil problem. The number that decides
 * whether the product works for its actual users is the Tamil and Tanglish one.
 */
export const summariseByLanguage = (
  scored: ScoredCase[],
  cases: VoiceEvalCase[]
): LanguageScore[] => {
  const languageById = new Map(cases.map((testCase) => [testCase.id, testCase.expected.language]));
  const buckets = new Map<string, ScoredCase[]>();

  for (const row of scored) {
    const language = languageById.get(row.id) ?? 'unknown';
    const bucket = buckets.get(language) ?? [];
    bucket.push(row);
    buckets.set(language, bucket);
  }

  return [...buckets.entries()]
    .map(([language, rows]) => {
      const usable = rows.filter((row) => row.usable).length;
      const amountCorrect = rows.filter((row) => row.fields.amount === 'hit').length;
      return {
        language,
        cases: rows.length,
        usable,
        usableRate: rows.length === 0 ? 0 : usable / rows.length,
        amountCorrect,
        headline: `${((rows.length === 0 ? 0 : usable / rows.length) * 100).toFixed(1)}% usable (${usable}/${rows.length})`,
      };
    })
    .sort((a, b) => b.cases - a.cases);
};

export type EvalReport = {
  cases: number;
  parsed: number;
  usable: number;
  usableRate: number;
  criticalAccuracy: number;
  falseFills: number;
  fields: FieldScore[];
  failures: ScoredCase[];
  /** The single headline number: usable share, as a percentage string. */
  headline: string;
  /** Per-language split. The blended headline hides the language that matters. */
  byLanguage: LanguageScore[];
};

export const buildReport = (scored: ScoredCase[], casesById: VoiceEvalCase[] = []): EvalReport => {
  const cases = scored.length;
  const parsed = scored.filter((row) => row.parsed).length;
  const usable = scored.filter((row) => row.usable).length;

  const fields: FieldScore[] = scoredFields.map((field) => {
    const hits = scored.filter((row) => row.fields[field] === 'hit').length;
    return { field, hits, total: cases, accuracy: cases === 0 ? 0 : hits / cases };
  });

  const criticalHits = criticalVoiceFields.reduce(
    (total, field) => total + scored.filter((row) => row.fields[field] === 'hit').length,
    0
  );
  const criticalTotal = criticalVoiceFields.length * cases;

  const falseFills = scored.reduce((total, row) => total + row.hallucinated.length, 0);
  const usableRate = cases === 0 ? 0 : usable / cases;

  return {
    cases,
    parsed,
    usable,
    usableRate,
    criticalAccuracy: criticalTotal === 0 ? 0 : criticalHits / criticalTotal,
    falseFills,
    fields,
    failures: scored.filter((row) => !row.usable),
    headline: `${(usableRate * 100).toFixed(1)}% usable (${usable}/${cases})`,
    byLanguage: summariseByLanguage(scored, casesById),
  };
};

/** Human-readable table, for the terminal and for pasting into a doc. */
export const formatReport = (report: EvalReport): string => {
  const lines: string[] = [];

  lines.push(`cases:            ${report.cases}`);
  lines.push(`schema-valid:     ${report.parsed}/${report.cases}`);
  lines.push(`usable:           ${report.headline}`);
  lines.push(`critical fields:  ${(report.criticalAccuracy * 100).toFixed(1)}%`);
  lines.push(`false fills:      ${report.falseFills} (values invented where none was spoken)`);

  if (report.byLanguage.length > 0) {
    lines.push('');
    lines.push('by language (the in-scope number is Tamil and Tanglish):');
    for (const entry of report.byLanguage) {
      const rate = (entry.usableRate * 100).toFixed(1).padStart(5);
      lines.push(
        `  ${entry.language.padEnd(8)} ${rate}% usable  amount ${entry.amountCorrect}/${entry.cases}  (${entry.usable}/${entry.cases})`
      );
    }
  }
  lines.push('');
  lines.push('per field:');
  for (const field of report.fields) {
    const bar = '█'.repeat(Math.round(field.accuracy * 20)).padEnd(20, '·');
    lines.push(
      `  ${field.field.padEnd(22)} ${bar} ${(field.accuracy * 100).toFixed(1).padStart(5)}%  ${field.hits}/${field.total}`
    );
  }

  if (report.failures.length > 0) {
    lines.push('');
    lines.push(`failures (${report.failures.length}):`);
    for (const failure of report.failures) {
      const missed = Object.entries(failure.fields)
        .filter(([, outcome]) => outcome !== 'hit')
        .map(([field, outcome]) => `${field}:${outcome}`);
      lines.push(`  ${failure.id}  ${failure.parseError ?? missed.join(', ')}`);
    }
  }

  return lines.join('\n');
};
