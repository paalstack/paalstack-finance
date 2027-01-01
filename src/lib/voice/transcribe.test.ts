// @vitest-environment node

import { describe, expect, it } from 'vitest';

import { classifyTranscript } from './transcribe';

/**
 * The classifier is the whole reason the retry exists, so it is tested against
 * the real strings the provider returned for the committed recordings rather
 * than invented ones.
 *
 * The failure it guards: `whisper-large-v3` with no language hint detected a
 * Tamil clip as Kannada and an English clip as Telugu, then transcribed them in
 * those scripts. The extractor would have been handed Kannada and asked for a
 * rupee amount.
 */
describe('classifyTranscript', () => {
  it('accepts Tamil script', () => {
    expect(classifyTranscript('மூவாயிரம் ரூபாய் வீட்டு வாடகை கொடுத்தேன்')).toBe('usable');
  });

  it('accepts Latin script, which covers English and Roman Tanglish', () => {
    expect(classifyTranscript('I paid 1200 rupees for the electricity bill.')).toBe('usable');
    expect(classifyTranscript('petrol ku 200 ruba kuduthen')).toBe('usable');
  });

  it('accepts a mixed Tamil and Latin line', () => {
    expect(classifyTranscript('yesterday dinnerக்கு 1500 ரூபா spin பண்ணேன்')).toBe('usable');
  });

  it('rejects the Kannada misdetection that a Tamil clip produced', () => {
    // Verbatim from Groq for r-ta-05.
    expect(classifyTranscript('ಎನ್ನೂರು ರೂಬಾಯ್ ಮಿಂಸಾರಬಿಲ್ ಕಟಿನೆನ್')).toBe('wrong-script');
  });

  it('rejects the Telugu misdetection that an English clip produced', () => {
    // Verbatim from Groq for r-en-09.
    expect(classifyTranscript('పిక్టి రూపిస్ కాస్ టూదా ఆటో డ్రివర్')).toBe('wrong-script');
  });

  it('rejects Devanagari, which is Hindi and out of scope', () => {
    expect(classifyTranscript('मैंने 500 रुपये खर्च किए')).toBe('wrong-script');
  });

  it('treats whitespace as empty', () => {
    expect(classifyTranscript('')).toBe('empty');
    expect(classifyTranscript('   \n ')).toBe('empty');
  });
});
