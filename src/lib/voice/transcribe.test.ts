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

/**
 * A rate limit must not be retried.
 *
 * The probe against Groq's free tier spent 100 requests in a day, and the first
 * version of this file answered each 429 with two more calls, which spent the
 * quota faster and reported the provider's limit as though the audio had been
 * unintelligible. The distinction matters to the user: "wait a minute" and "I
 * did not catch that" call for different actions.
 *
 * This asserts the shape rather than the network: a `RateLimitedError` carries
 * the 429 status, and the route maps it through the shared error handler, so the
 * client sees `RATE_LIMITED` rather than `EXTERNAL_SERVICE_ERROR`.
 */
describe('toTranscriptionError', () => {
  /**
   * The mapping is a pure function so it can be asserted without a network call.
   * An earlier version matched on the message text; it was replaced because the
   * SDK puts the status in a structured field and prose is not an API.
   */
  it('turns a 429 into RateLimitedError', async () => {
    const { toTranscriptionError } = await import('./transcribe');
    const { RateLimitedError } = await import('@/lib/utils/error');

    const mapped = toTranscriptionError(
      Object.assign(new Error('Rate limit reached'), {
        statusCode: 429,
      })
    );

    expect(mapped).toBeInstanceOf(RateLimitedError);
    expect(mapped.statusCode).toBe(429);
  });

  it('does not treat a message that merely mentions rate limit as a 429', async () => {
    const { toTranscriptionError } = await import('./transcribe');
    const { RateLimitedError } = await import('@/lib/utils/error');

    const mapped = toTranscriptionError(new Error('rate limit reached for something else'));

    expect(mapped).not.toBeInstanceOf(RateLimitedError);
    expect(mapped.statusCode).toBe(502);
  });

  it('turns anything else into a 502', async () => {
    const { toTranscriptionError } = await import('./transcribe');

    const mapped = toTranscriptionError(new Error('socket hang up'));

    expect(mapped.statusCode).toBe(502);
    expect(mapped.message).toContain('socket hang up');
  });
});

describe('rate limits are distinguishable from failures', () => {
  it('RateLimitedError maps to a 429', async () => {
    const { RateLimitedError } = await import('@/lib/utils/error');

    const error = new RateLimitedError('The speech recogniser is rate limited right now.');
    expect(error.statusCode).toBe(429);
    expect(error.code).toBe('RATE_LIMITED');
  });

  it('ExternalServiceError maps to a 502, so the two cannot be confused', async () => {
    const { ExternalServiceError } = await import('@/lib/utils/error');

    const error = new ExternalServiceError('Transcription', 'the request failed');
    expect(error.statusCode).toBe(502);
  });
});
