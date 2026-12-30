/**
 * What the product supports today, and what it does not.
 *
 * Scope decision, 2026-12-30, on the owner's instruction: Tamil and English
 * only. He does not speak Hindi or Telugu, so a Hindi case that fails tells him
 * nothing he can act on, and a Hindi case that passes proves nothing about the
 * users he can actually reach. Expanding later is a matter of adding cases back
 * and recording them; the extraction prompt and the amount parser already carry
 * the other languages.
 *
 * "mixed" is in scope because Tanglish is how Tamil speakers actually talk
 * about money. A sentence like "petrol ku 200 ruba kuduthen" is the target
 * user, not an edge case, and excluding it would flatter the score.
 *
 * The unit tests deliberately still cover Devanagari and Telugu script. They
 * cost nothing, they protect the parser for the day the scope widens, and a
 * regression there would be invisible until someone tries to expand.
 */

export const supportedLanguages = ['en', 'ta', 'mixed'] as const;

export type SupportedLanguage = (typeof supportedLanguages)[number];

/** Languages the extraction prompt and guard know about but the product does not yet sell. */
export const deferredLanguages = ['hi', 'te'] as const;

export const isSupportedLanguage = (language: string): language is SupportedLanguage =>
  (supportedLanguages as readonly string[]).includes(language);

/** A human label, for a report a person reads. */
export const languageLabel = (language: string): string => {
  switch (language) {
    case 'en':
      return 'English';
    case 'ta':
      return 'Tamil';
    case 'mixed':
      return 'Tanglish';
    case 'hi':
      return 'Hindi (deferred)';
    case 'te':
      return 'Telugu (deferred)';
    default:
      return language;
  }
};
