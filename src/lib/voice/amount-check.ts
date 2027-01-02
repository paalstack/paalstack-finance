/**
 * Checks that an extracted amount is actually supported by the utterance.
 *
 * Why this exists: the first real recording produced three amounts the speaker
 * never said. "భోజనానికి వెయ్యి ఐదు వందల రూపాయలు" (one thousand five hundred) came
 * back as 100. "डेढ़ हज़ार" (one and a half thousand) came back as 1000.
 * "లక్షన్నర" (one and a half lakh) came back as 100000. Every one of those would
 * have posted to the ledger, because the guard only checked that the amount was
 * positive and plausible.
 *
 * An amount that cannot be traced to a number the speaker uttered is a guess,
 * whatever the model's confidence. This module finds the numbers a listener
 * could hear, and the guard refuses the write when the extracted amount matches
 * none of them.
 *
 * How it works: digits are matched directly. Number words are tokenised in
 * order, longest word first, then composed with the ordinary rules of spoken
 * arithmetic, where a scale word multiplies what precedes it and a larger scale
 * closes the group:
 *
 *   "two thousand five hundred"  ->  2*1000 + 5*100  =  2500
 *   "வెయ్యి ఐదు వందల"           ->  1000 + 5*100     =  1500
 *
 * Scope, stated plainly: the lexicon covers digits, English number words,
 * Indian scale words, and the forms in the recording pack. It is not a general
 * number parser. A word outside this list is invisible, so the check fails open
 * for exotic phrasing rather than blocking a valid transaction. That trade is
 * deliberate: a false block teaches the user to distrust the app, while a
 * missed exotic number is still caught by the read-back.
 */

/** A number the utterance appears to contain, and where it came from. */
export type SpokenNumber = {
  value: number;
  /** The text that produced it, for the clarification question. */
  source: string;
};

type Token =
  | { kind: 'unit'; value: number; source: string }
  | { kind: 'scale'; value: number; source: string }
  /**
   * A Hindi fractional unit: डेढ़ (1.5), ढाई (2.5). It multiplies the scale that
   * follows it rather than adding to it, so "डेढ़ हज़ार" is 1500 and not
   * 1.5 + 1000. Treating it as an ordinary unit made the composer read the
   * bare scale "हज़ार" as 1000 on its own, which reported 1000 as a number the
   * speaker said and made the wrong amount look supported.
   */
  | { kind: 'fraction'; value: number; source: string };

/**
 * Scale words. A scale at or above 1000 closes the group in front of it, which
 * is why "two thousand five hundred" is 2500 and not 200500.
 */
const SCALES: { words: string[]; value: number }[] = [
  {
    words: ['crore', 'crores', 'கோடி', 'करोड़', 'కోటి'],
    value: 10_000_000,
  },
  {
    // "lakshanara" and its misheard variants are one word in Telugu, handled in
    // COMPOUNDS below.
    words: ['lakh', 'lakhs', 'lak', 'லட்சம்', 'இலட்சம்', 'लाख', 'లక్ష'],
    value: 100_000,
  },
  {
    // No bare 'k' here. The tokeniser scans for lexicon words as substrings, so
    // a single-letter scale matched the "k" inside "tickets" and composed a
    // phantom 1000. A one-letter scale is only ever valid immediately after
    // digits, which DIGIT_SCALES handles with a real pattern.
    /**
     * `ஆயிரத்து` was listed twice, which is harmless but hid that the bare
     * inflected `ஆயிரத்த` was missing: `ஆயிரத்த ரூபாய்` (a thousand rupees)
     * tokenised to nothing, so a plain amount became invisible to the guard.
     */
    words: ['thousand', 'ஆயிரம்', 'ஆயிரத்து', 'ஆயிரத்த', 'हज़ार', 'हजार', 'వేల', 'వెయ్యి', 'వేయి'],
    value: 1_000,
  },
  {
    words: ['hundred', 'நூறு', 'सौ', 'వంద', 'వందల'],
    value: 100,
  },
];

/**
 * Hindi fractions. Separate from UNITS because they multiply the next scale
 * instead of adding to the running total.
 */
const FRACTIONS: { words: string[]; value: number }[] = [
  { words: ['डेढ़', 'dedh'], value: 1.5 },
  { words: ['ढाई', 'dhai'], value: 2.5 },
  { words: ['सवा', 'sawa'], value: 1.25 },
  { words: ['पौने', 'paune'], value: 0.75 },
];

/**
 * Units. English is composed from digits and tens; the Indian languages name
 * most numbers as a single word, so each word is a unit that composes with the
 * scale that follows it.
 */
const UNITS: { words: string[]; value: number }[] = [
  // English
  { words: ['zero'], value: 0 },
  { words: ['one'], value: 1 },
  { words: ['two'], value: 2 },
  { words: ['three'], value: 3 },
  { words: ['four'], value: 4 },
  { words: ['five'], value: 5 },
  { words: ['six'], value: 6 },
  { words: ['seven'], value: 7 },
  { words: ['eight'], value: 8 },
  { words: ['nine'], value: 9 },
  { words: ['ten'], value: 10 },
  { words: ['eleven'], value: 11 },
  { words: ['twelve'], value: 12 },
  { words: ['thirteen'], value: 13 },
  { words: ['fourteen'], value: 14 },
  { words: ['fifteen'], value: 15 },
  { words: ['sixteen'], value: 16 },
  { words: ['seventeen'], value: 17 },
  { words: ['eighteen'], value: 18 },
  { words: ['nineteen'], value: 19 },
  { words: ['twenty'], value: 20 },
  { words: ['thirty'], value: 30 },
  { words: ['forty'], value: 40 },
  { words: ['fifty'], value: 50 },
  { words: ['sixty'], value: 60 },
  { words: ['seventy'], value: 70 },
  { words: ['eighty'], value: 80 },
  { words: ['ninety'], value: 90 },

  // Tamil, as single words. These are the forms the recording pack uses.
  { words: ['ஐந்நூறு'], value: 500 },
  { words: ['இருநூறு'], value: 200 },
  { words: ['முந்நூறு'], value: 300 },
  { words: ['நானூறு'], value: 400 },
  { words: ['அறுநூறு'], value: 600 },
  { words: ['எழுநூறு'], value: 700 },
  { words: ['எண்ணூறு'], value: 800 },
  { words: ['தொள்ளாயிரம்'], value: 900 },
  { words: ['இருபத்தைந்தாயிரம்'], value: 25_000 },
  { words: ['ஐம்பதாயிரம்'], value: 50_000 },
  { words: ['மூவாயிரம்'], value: 3_000 },
  { words: ['ஐம்பது'], value: 50 },
  { words: ['இருபது'], value: 20 },
  { words: ['நூறு'], value: 100 },
  { words: ['ஆயிரம்'], value: 1_000 },

  /**
   * Spellings IndicConformer actually returns.
   *
   * The list above was written from the recording pack's own word forms, which
   * is circular: it only knows the words the person who wrote the prompts used.
   * Run against IndicConformer's Tamil model, every clip came back as Tamil
   * number words, and six of them were spellings the lexicon did not have, so
   * `spokenNumbers` reported no number at all and the guard refused a
   * transaction it had extracted correctly.
   *
   * Each pair is the variant against the form it degrades from:
   *
   *   ஐநூறு      for ஐந்நூறு (500)      - dropped a ன
   *   எட்நூறு     for எண்ணூறு (800)      - the ண doubled into a retroflex
   *   இரநூறு      for இருநூறு (200)      - dropped a ு
   *   அறுபது      60, absent entirely
   *   தொண்ணூறு    90, absent entirely
   *   நூத்தம்பது   150, the spoken form of நூற்று ஐம்பது
   *   இரநூத்தம்பது 250, likewise
   *   அஞ்சாயிரம்   5000, "five thousand"
   *
   * Longer words win because `tokenise` sorts by length, so adding these does
   * not make நூறு stop matching on its own.
   */
  { words: ['ஐநூறு'], value: 500 },
  { words: ['எட்நூறு'], value: 800 },
  { words: ['இரநூறு'], value: 200 },
  /**
   * The inflected forms, which is what a transcript actually contains.
   *
   * `ஆயிரம்` is the citation form; `ஆயிரத்த` is the one that appears in
   * compounds, and it was missing. So `ஆயிரத்த நூறு` (a thousand, a hundred) read
   * as just 100 - the composer saw only நூறு and dropped the thousand entirely,
   * a ten-times under-read that no downstream check can detect because 100 is a
   * perfectly plausible amount. Same for `நூற்று`, the compound form of நூறு:
   * `நூற்று ஐம்பது` is 150 and was reading as 50.
   *
   * Both are the README's own examples, which listed them as handled while the
   * lexicon did not have them. Found by checking the claim against the code
   * rather than trusting the table.
   */
  { words: ['நூற்று'], value: 100 },
  { words: ['அறுபது'], value: 60 },
  { words: ['தொண்ணூறு'], value: 90 },
  { words: ['நூத்தம்பது'], value: 150 },
  { words: ['இரநூத்தம்பது'], value: 250 },
  { words: ['அஞ்சாயிரம்', 'அஞ்சரை'], value: 5_000 },

  // Telugu, as single words and phrases.
  { words: ['యాభై'], value: 50 },
  { words: ['నూరు'], value: 100 },
  { words: ['ఐదు'], value: 5 },
  { words: ['రెండు'], value: 2 },
  { words: ['మూడు'], value: 3 },
  { words: ['పది'], value: 10 },
  { words: ['ఎనిమిది'], value: 8 },
  { words: ['తొమ్మిది'], value: 9 },
];

/**
 * Words that are a whole amount by themselves, including the compound forms
 * the recording pack uses. These are matched before the composer runs, so they
 * win over a partial reading of the same string.
 */
const COMPOUNDS: { words: string[]; value: number }[] = [
  // Telugu "one and a half lakh", as one word. The second spelling is what
  // whisper returned on the real recording.
  { words: ['లక్షన్నర', 'లక్షందర'], value: 150_000 },
  // Tamil "one thousand five hundred", read as one phrase.
  { words: ['ஆயிரத்து ஐந்நூறு'], value: 1_500 },
  /**
   * "A thousand, a hundred" - 1100, spoken as two scale words.
   *
   * A compound rather than two lexicon entries, because ஆயிரத்த is a scale and
   * the composer multiplies a scale by whatever number follows it, so
   * `ஆயிரத்த நூறு` composed to 100000. This is r-tan-06, where the transcript
   * said 1100 and the extractor returned 1600; the lexicon's own reading of the
   * transcript was 100 until this existed, so the guard could not have flagged
   * the mismatch either way.
   */
  { words: ['ஆயிரத்த நூறு'], value: 1_100 },
  // Roman Tanglish forms from the pack.
  { words: ['innooru'], value: 200 },
  { words: ['ainooru'], value: 500 },
];

const TOLERANCE = 0.01;

const push = (list: SpokenNumber[], value: number, source: string): void => {
  if (Number.isFinite(value) && value > 0) list.push({ value, source });
};

/**
 * Scale words usable directly after digits, longest first so "lakh" is not read
 * as "l" followed by leftover letters.
 *
 * A Latin-only table here was a bug. `\b` is defined against [A-Za-z0-9_], so it
 * never fires after a Devanagari or Tamil letter, and "1.5 लाख" produced
 * [1.5, 100000] with no 150000 anywhere. That is the exact failure the amount
 * check exists to catch, reproduced inside the check itself.
 */
const DIGIT_SCALES: { word: string; value: number }[] = [
  ...SCALES.flatMap((entry) => entry.words.map((word) => ({ word, value: entry.value }))),
  // Digit shorthand: "5k", "1.5l", "2cr". Only meaningful glued to a number.
  { word: 'k', value: 1_000 },
  { word: 'l', value: 100_000 },
].sort((a, b) => b.word.length - a.word.length);

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Digits, with "5k" / "1.5 lakh" / "1.5 लाख" shorthand and Indian digit grouping.
 *
 * Returns the text with every consumed span blanked, so later passes cannot read
 * the mantissa or the scale word a second time. Without that, "1.5 lakh" also
 * offers 1.5 and 100000 as amounts the speaker said, and a model returning
 * 100000 for one and a half lakh would look supported.
 */
const findDigits = (text: string): { found: SpokenNumber[]; remaining: string } => {
  const found: SpokenNumber[] = [];
  let remaining = text;

  for (const { word, value } of DIGIT_SCALES) {
    // A single-letter unit must not swallow the first letter of a following
    // word: "15 litres" is not fifteen lakh.
    const tail = word.length === 1 ? '(?![a-z])' : '';
    const pattern = new RegExp(`(\\d+(?:[.,]\\d+)?)\\s*${escapeRegex(word)}${tail}`, 'gi');
    remaining = remaining.replace(pattern, (match: string, mantissa: string) => {
      push(found, Number(mantissa.replace(/,/g, '')) * value, match.trim());
      return ' ';
    });
  }

  /**
   * Rupees plus paise compose into one amount: "45 rupees 50 paise" is 45.50,
   * not two numbers. Without this a legitimate paise price fails the support
   * check and the guard asks about a transaction that was perfectly clear.
   */
  for (const match of remaining.matchAll(
    /(\d[\d,]*)\s*(?:rupees?|ரூபாய்|रुपये|రూపాయల)?\s*(\d{1,2})\s*(?:paise|பைசா|पैसे|పైసల)/gi
  )) {
    const rupees = Number((match[1] ?? '').replace(/,/g, ''));
    const paise = Number(match[2]);
    push(found, rupees + paise / 100, match[0]);
  }

  for (const match of remaining.matchAll(/\d[\d,]*\.?\d*/g)) {
    push(found, Number(match[0].replace(/,/g, '')), match[0]);
  }

  return { found, remaining };
};

/** Longest-match-first tokenisation of every known number word, in order. */
const tokenise = (text: string): Token[] => {
  const lower = text.toLowerCase();

  // Longest word first, so "ஆயிரத்து" is not read as "ஆயிரம்" plus leftovers.
  const lexicon: { word: string; token: Token }[] = [
    ...SCALES.flatMap((entry) =>
      entry.words.map((word) => ({
        word,
        token: { kind: 'scale' as const, value: entry.value, source: word },
      }))
    ),
    ...UNITS.flatMap((entry) =>
      entry.words.map((word) => ({
        word,
        token: { kind: 'unit' as const, value: entry.value, source: word },
      }))
    ),
    ...FRACTIONS.flatMap((entry) =>
      entry.words.map((word) => ({
        word,
        token: { kind: 'fraction' as const, value: entry.value, source: word },
      }))
    ),
  ].sort((a, b) => b.word.length - a.word.length);

  const tokens: Token[] = [];
  let index = 0;

  while (index < lower.length) {
    const hit = lexicon.find((entry) => lower.startsWith(entry.word, index));
    if (hit) {
      tokens.push(hit.token);
      index += hit.word.length;
      continue;
    }
    index += 1;
  }

  return tokens;
};

/** Applies spoken arithmetic to the token stream. */
const compose = (tokens: Token[]): SpokenNumber[] => {
  const found: SpokenNumber[] = [];
  let total = 0;
  let current = 0;
  /** Set by a fraction, consumed by the next scale. */
  let fraction: number | null = null;
  let touched = false;

  const flush = (): void => {
    if (touched) push(found, total + current, String(total + current));
    total = 0;
    current = 0;
    fraction = null;
    touched = false;
  };

  for (const token of tokens) {
    if (token.kind === 'fraction') {
      // A fraction only means something with a scale after it. On its own it
      // is not an amount anyone states.
      fraction = token.value;
      touched = true;
      continue;
    }

    if (token.kind === 'unit') {
      current += token.value;
      fraction = null;
      touched = true;
      continue;
    }

    // Scale. A preceding fraction replaces the implicit "one". `??` is wrong
    // here on purpose: a zero current means "no unit was stated", which must
    // fall through to the fraction and then to one.
    // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
    const base = current || fraction || 1;
    if (token.value >= 1_000) {
      total += base * token.value;
      current = 0;
    } else {
      current = base * token.value;
    }
    fraction = null;
    touched = true;
  }
  flush();

  return found;
};

/** Every number a listener could plausibly have heard in the utterance. */
export const spokenNumbers = (utterance: string): SpokenNumber[] => {
  const digits = findDigits(utterance.toLowerCase());
  const all: SpokenNumber[] = [...digits.found];

  /**
   * Compound words first: they are a complete amount on their own, and the
   * text they cover must be blanked out before composition.
   *
   * Without this, "లక్షన్నర" (one and a half lakh) also leaves "లక్ష" visible to
   * the composer, which then reads a bare scale as one lakh and reports both
   * 150000 and 100000. Reporting the wrong value as heard is worse than
   * reporting nothing, because it makes the wrong amount look supported.
   */
  let remaining = digits.remaining;
  for (const { words, value } of COMPOUNDS) {
    for (const word of words) {
      if (remaining.includes(word)) {
        push(all, value, word);
        remaining = remaining.split(word).join(' ');
      }
    }
  }

  all.push(...compose(tokenise(remaining)));

  // De-duplicate identical values so the clarification question stays short.
  const seen = new Set<number>();
  return all.filter((entry) => {
    if (seen.has(entry.value)) return false;
    seen.add(entry.value);
    return true;
  });
};

/**
 * Splits a spoken number into the parts it was composed from.
 *
 * "one thousand five hundred" is 1500 and also a mention of 1000 and 500. When
 * an extractor returns 100 for that phrase, it has picked one fragment of the
 * number rather than invented a value, and the plain support check cannot see
 * it because no fragment equals 100 either.
 *
 * This is not academic. The first real recording produced exactly that: the
 * Tamil line "ஆயிரத்து ஐந்நூறு ரூபாய்" (one thousand five hundred) came back as
 * 100, with the amount passing every other guard because 100 is positive,
 * plausible and, on its own, entirely unremarkable.
 *
 * Returns the composed total first, then its parts.
 */
export const numberParts = (utterance: string): number[] => {
  const text = utterance.toLowerCase();
  const found: number[] = [];
  let remaining = text;

  // Compound words first, so a whole phrase is not broken into fragments.
  const compounds: { word: string; value: number }[] = COMPOUNDS.flatMap((entry) =>
    entry.words.map((word) => ({ word, value: entry.value }))
  );

  for (const { word, value } of compounds) {
    if (remaining.includes(word)) {
      found.push(value);
      remaining = remaining.split(word).join(' ');
    }
  }

  const tokens = tokenise(remaining);
  if (tokens.length === 0) return [...new Set(found)].sort((a, b) => b - a);

  /**
   * Walk the tokens and record every composed group, not just the final total.
   *
   * "five hundred" is one group worth 500, and a group is exactly what an
   * extractor picks up when it reads half a number. Reporting only the total
   * would make 500 invisible and let it post as the amount.
   */
  let total = 0;
  let current = 0;
  let fraction: number | null = null;

  for (const token of tokens) {
    if (token.kind === 'fraction') {
      fraction = token.value;
      continue;
    }
    if (token.kind === 'unit') {
      current += token.value;
      fraction = null;
      continue;
    }

    // `??` is wrong here on purpose: a zero current means no unit was stated,
    // which must fall through to the fraction and then to one.
    // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
    const base = current || fraction || 1;
    const group = base * token.value;
    found.push(group);
    if (token.value >= 1_000) {
      total += group;
      current = 0;
    } else {
      current = group;
    }
    fraction = null;
  }

  found.push(total + current);

  return [...new Set(found.filter((value) => value > 0))].sort((a, b) => b - a);
};

export const amountIsNumberFragment = (amount: number, utterance: string): boolean => {
  const parts = numberParts(utterance);
  if (parts.length < 2) return false;

  const total = parts[0];
  if (total === undefined) return false;
  if (Math.abs(total - amount) <= TOLERANCE) return false;

  return parts.some((part) => Math.abs(part - amount) <= TOLERANCE);
};

/**
 * Comma groups no one could have written.
 *
 * A comma in a number is a thousands separator, and both the Western grouping
 * (1,200) and the Indian one (1,50,000) end in exactly three digits. So "22,00"
 * is not a number, it is a number that lost its last digit, and the recogniser
 * is where it went.
 *
 * Measured, not hypothetical. Transcribing the recording pack with tinyasr
 * produced three of them in ten English clips:
 *
 *   said: HDFC home loan EMI 22,000 debited.    heard: 22,00   -> posted 2,200
 *   said: Spent 12,000 rupees on baby diapers.  heard: 12,00   -> posted 1,200
 *   said: I got 5,000 rupees from Ramesh.       heard: 5,00    -> posted 500
 *
 * Every one of those parses cleanly, appears in the transcript, and passes
 * `checkAmountSupported`, because the damaged string IS a number the transcript
 * contains. The evidence is wrong, and no downstream check can tell. Asking is
 * the only honest answer.
 */
const COMMA_GROUP = /\d{1,3}(?:,\d+)+/g;

export const hasMalformedGrouping = (utterance: string): boolean =>
  (utterance.match(COMMA_GROUP) ?? []).some((match) => {
    const groups = match.split(',');
    const last = groups[groups.length - 1] ?? '';
    // The final group is three digits in both groupings. Anything else means a
    // digit was dropped, which is the failure this exists to catch.
    if (last.length !== 3) return true;
    return groups.slice(0, -1).some((group) => group.length === 0 || group.length > 3);
  });

export type AmountSupport =
  { supported: true; matched: SpokenNumber } | { supported: false; heard: SpokenNumber[] };

/**
 * True when the extracted amount equals a number the utterance contains.
 *
 * Returns the numbers it did hear when there is no match, so the guard can ask
 * "you said 1,500, is that right?" rather than a generic "check the amount".
 */
export const checkAmountSupported = (amount: number, utterance: string): AmountSupport => {
  const heard = spokenNumbers(utterance);

  // No number in the utterance at all. Nothing to compare against, so this
  // check cannot fail the extraction; the missing-amount rule owns that case.
  if (heard.length === 0) return { supported: true, matched: { value: amount, source: '' } };

  const matched = heard.find((entry) => Math.abs(entry.value - amount) <= TOLERANCE);
  if (matched) return { supported: true, matched };

  return { supported: false, heard };
};
