import { describe, expect, it } from 'vitest';

import { evalCases } from './eval-cases';
import { deferredLanguages, isSupportedLanguage, languageLabel, supportedLanguages } from './scope';

/**
 * The scope decision of 2026-12-30: Tamil and English, with Tanglish in scope
 * because that is how the target user actually speaks about money.
 *
 * These tests exist so the scope cannot drift silently. A future change that
 * quietly pulls Hindi back into the headline would change the number that
 * decides the roadmap, and nobody would notice it in a diff.
 */
describe('scope', () => {
  it('treats Tamil, English and Tanglish as supported', () => {
    expect(isSupportedLanguage('en')).toBe(true);
    expect(isSupportedLanguage('ta')).toBe(true);
    expect(isSupportedLanguage('mixed')).toBe(true);
  });

  it('treats Hindi and Telugu as deferred', () => {
    for (const language of deferredLanguages) {
      expect(isSupportedLanguage(language)).toBe(false);
    }
  });

  it('rejects an unknown language rather than assuming support', () => {
    expect(isSupportedLanguage('klingon')).toBe(false);
  });

  it('does not overlap the two lists', () => {
    for (const language of deferredLanguages) {
      expect(supportedLanguages).not.toContain(language);
    }
  });

  it('labels every supported language for a human report', () => {
    expect(languageLabel('en')).toBe('English');
    expect(languageLabel('ta')).toBe('Tamil');
    expect(languageLabel('mixed')).toBe('Tanglish');
    // A deferred label must say so, so a stray row in a table is not mistaken
    // for something the product claims to do.
    expect(languageLabel('hi')).toContain('deferred');
    expect(languageLabel('te')).toContain('deferred');
  });
});

describe('the eval corpus respects the scope', () => {
  const inScope = evalCases.filter((testCase) => isSupportedLanguage(testCase.expected.language));
  const outOfScope = evalCases.filter(
    (testCase) => !isSupportedLanguage(testCase.expected.language)
  );

  it('has enough in-scope cases to mean something', () => {
    // Below this the confidence interval swallows any real difference, which is
    // the whole reason the harness exists.
    expect(inScope.length).toBeGreaterThanOrEqual(20);
  });

  it('covers both English and Tamil in scope', () => {
    const languages = new Set(inScope.map((testCase) => testCase.expected.language));
    expect(languages.has('en')).toBe(true);
    expect(languages.has('ta')).toBe(true);
    expect(languages.has('mixed')).toBe(true);
  });

  it('keeps the deferred cases rather than deleting them', () => {
    // They are regression cover for the parser and the prompt. Deleting them
    // would make widening the scope later a rewrite instead of a config change.
    expect(outOfScope.length).toBeGreaterThan(0);
  });

  it('has unique case ids', () => {
    const ids = evalCases.map((testCase) => testCase.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('includes the failure modes that broke the first real recording', () => {
    // A spoken number word that came back an order of magnitude wrong, and a
    // bare amount with no stated direction. Both must stay in the corpus.
    const ids = new Set(evalCases.map((testCase) => testCase.id));
    expect(ids.has('ta-01')).toBe(true);
    expect(ids.has('gap-02')).toBe(true);
  });
});
