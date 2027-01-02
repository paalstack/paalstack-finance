import { createOpenAI } from '@ai-sdk/openai';
import { transcribe } from 'ai';

import { env } from '@/lib/env';
import { ExternalServiceError, type FinanceError, RateLimitedError } from '@/lib/utils/error';

/**
 * Speech to text, for the voice capture path.
 *
 * `AI_PROVIDER` points at a chat model (OpenRouter or NVIDIA NIM), and neither
 * serves an audio transcription endpoint. So transcription is configured
 * separately, through the same OpenAI-compatible shape: Whisper on Groq or
 * OpenAI, or any local or proxy endpoint speaking `/v1/audio/transcriptions`.
 *
 * ## Why this file retries
 *
 * Measured on the committed recordings against Groq's `whisper-large-v3`, leaving
 * language detection to the provider produced the wrong answer on 7 of 23 cases
 * that completed. Every one of those 7 was the same failure: a Tamil or English
 * clip detected as Telugu or Kannada and returned in that script.
 *
 *   "எண்ணூறு ரூபாய் மின்சார பில் கட்டினேன்"  ->  Kannada script
 *   "I paid 250 rupees to the auto driver" ->  Telugu script
 *
 * A wrong-script transcript is worse than a refusal. The extractor is handed
 * Kannada and asked for a rupee amount, and the guard then has to catch a number
 * that was never really heard. Re-running the same audio with `language: 'ta'`
 * recovered several of them outright.
 *
 * So detection is not trusted. The text is classified by script, and an
 * out-of-scope script or an empty result is retried with an explicit hint. The
 * extra provider call only happens on cases that already failed.
 *
 * ## Why the SDK's `language` field is not used for the decision
 *
 * `@ai-sdk/openai` maps the provider's language name through a fixed table
 * (`languageMap` in its dist). That table carries `tamil` and `kannada` but not
 * `telugu`, so a Telugu detection arrives as `undefined` and is
 * indistinguishable from "not detected". The script of the text is a fact about
 * the output; the mapped field is not.
 */

/**
 * Scripts this product does not serve. Tamil (U+0B80-U+0BFF) is deliberately
 * absent from this range set because it is in scope.
 *
 * Devanagari, Bengali, Gurmukhi, Gujarati, Oriya, Telugu, Kannada, Malayalam. A
 * transcript containing any of these came from a misdetection, because the
 * speaker was recorded speaking Tamil, English or Tanglish.
 */
const OUT_OF_SCOPE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0900, 0x097f], // Devanagari
  [0x0980, 0x09ff], // Bengali
  [0x0a00, 0x0a7f], // Gurmukhi
  [0x0a80, 0x0aff], // Gujarati
  [0x0b00, 0x0b7f], // Oriya
  [0x0c00, 0x0c7f], // Telugu
  [0x0c80, 0x0cff], // Kannada
  [0x0d00, 0x0d7f], // Malayalam
];

const rangeClass = (ranges: ReadonlyArray<readonly [number, number]>): RegExp =>
  new RegExp(
    `[${ranges
      .map(([from, to]) => `${String.fromCharCode(from)}-${String.fromCharCode(to)}`)
      .join('')}]`
  );

const OUT_OF_SCOPE_SCRIPT = rangeClass(OUT_OF_SCOPE_RANGES);

const TAMIL_SCRIPT = rangeClass([[0x0b80, 0x0bff]]);

export type TranscriptVerdict =
  /** Nothing intelligible. A real outcome, not an error. */
  | 'empty'
  /** Tamil or Latin script. Usable. */
  | 'usable'
  /** Returned in a script this product does not serve. Must be retried. */
  | 'wrong-script';

export const classifyTranscript = (text: string): TranscriptVerdict => {
  if (text.trim().length === 0) return 'empty';
  if (OUT_OF_SCOPE_SCRIPT.test(text) && !TAMIL_SCRIPT.test(text)) return 'wrong-script';
  return 'usable';
};

export type TranscriptionOutcome = {
  transcript: string;
  /** The language hint that produced the accepted text, or null when auto-detect did. */
  language: string | null;
  /** How many provider calls it took. 1 on the happy path. */
  attempts: number;
  /** True when every attempt came back empty or in the wrong script. */
  degraded: boolean;
};

/**
 * Whether a provider is configured, as a pure rule.
 *
 * Both variables, not either. The provider client needs a key to authenticate and
 * a base URL to reach, so a deployment holding one and not the other cannot
 * transcribe - and a check that accepted either would tell `/voice` that voice
 * works on a deployment that answers 503 to every recording.
 *
 * Separated from `isTranscriptionEnabled` because `env` is a snapshot taken at
 * module load: `process.env` is read once by `createEnv`, so a test that assigns
 * `process.env.TRANSCRIBE_API_KEY` after import changes nothing and proves
 * nothing. Passing the two values in makes the rule testable without a live
 * provider or a second process.
 */
export const transcriptionConfigured = (
  apiKey: string | undefined,
  baseUrl: string | undefined
): boolean => Boolean(apiKey && baseUrl);

export const isTranscriptionEnabled = (): boolean =>
  transcriptionConfigured(env.TRANSCRIBE_API_KEY, env.TRANSCRIBE_BASE_URL);

const TRANSCRIBE_MODEL = env.TRANSCRIBE_MODEL;

/**
 * Maps a provider failure onto the error the rest of the app understands.
 *
 * A rate limit is not retryable here, and treating it as a failed transcription
 * is wrong twice over: it burns two more requests against a quota that is
 * already spent, and it reports a provider limit as though the audio were
 * unintelligible. Those call for different actions from the user, so they get
 * different status codes: 429 and 502.
 *
 * The status is read from `statusCode`, the structured field on the SDK's
 * `APICallError`, and never from the message text. Prose is not an API; a match
 * on "rate limit" is how this quietly stops working the day the wording changes.
 *
 * Exported so the mapping can be asserted without a network call.
 */
export const toTranscriptionError = (error: unknown): FinanceError => {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;

  if (status === 429) {
    return new RateLimitedError(
      'The speech recogniser is rate limited right now. Try again shortly.',
      { provider: 'transcription', status }
    );
  }

  const message = error instanceof Error ? error.message : 'The transcription request failed.';
  return new ExternalServiceError('Transcription', message);
};

/** One provider call. `language` is passed only when deliberately overriding detection. */
const callOnce = async ({
  audio,
  language,
}: {
  audio: Uint8Array;
  language?: string;
}): Promise<string> => {
  if (!env.TRANSCRIBE_API_KEY || !env.TRANSCRIBE_BASE_URL) {
    throw new ExternalServiceError(
      'Transcription',
      'Speech to text is not configured. Set TRANSCRIBE_BASE_URL and TRANSCRIBE_API_KEY to enable voice capture.'
    );
  }

  const client = createOpenAI({
    apiKey: env.TRANSCRIBE_API_KEY,
    baseURL: env.TRANSCRIBE_BASE_URL,
  });

  try {
    const result = await transcribe({
      model: client.transcription(TRANSCRIBE_MODEL),
      audio,
      /**
       * No `prompt`, deliberately.
       *
       * A prompt was here and it was actively harmful. Whisper conditions on it,
       * and an English-language prompt made the model *translate* rather than
       * transcribe: the Tamil line "எண்ணூறு ரூபாய் மின்சார பில் கட்டினேன்" came
       * back as "I have paid Rs. 800 in the minicab" with the prompt present and
       * as correct Tamil script without it.
       *
       * That matters because the guard's central check is whether the amount the
       * model extracted appears in the speaker's own words. A translation
       * silently rewrites those words, so the guard would be checking a sentence
       * the user never said.
       */
      providerOptions: {
        openai: {
          ...(language ? { language } : {}),
        },
      },
    });

    return result.text.trim();
  } catch (error) {
    throw toTranscriptionError(error);
  }
};

/**
 * Transcribes one audio clip, retrying past a wrong-script detection.
 *
 * `audio` is the raw bytes from the browser's MediaRecorder, which produces
 * `audio/webm` in Chrome and `audio/mp4` in Safari. The AI SDK sniffs the
 * container from the bytes, so the client's `Content-Type` is not needed and a
 * wrong one cannot mislead it. Both pass through untranscoded: the provider
 * accepts both, and a server-side ffmpeg step would add a binary dependency to
 * every deploy for no gain.
 *
 * Returns the transcript and how it was obtained, or throws on a provider
 * failure. An empty transcript is returned rather than replaced with a guess:
 * the eval recordings exist to catch exactly that substitution.
 */
export const transcribeAudio = async ({
  audio,
  language,
}: {
  audio: Uint8Array;
  /**
   * A deployment-level override (`TRANSCRIBE_LANGUAGE`). When set it is used for
   * the first attempt and no detection or retry happens: an operator who pinned
   * the language knows their users better than the detector does.
   */
  language?: string;
}): Promise<TranscriptionOutcome> => {
  const first = await callOnce({ audio, language });
  let attempts = 1;

  if (language) {
    return {
      transcript: first,
      language,
      attempts,
      degraded: classifyTranscript(first) !== 'usable',
    };
  }

  if (classifyTranscript(first) === 'usable') {
    return { transcript: first, language: null, attempts, degraded: false };
  }

  /**
   * Retry ladder, most likely first.
   *
   * `ta` before `en` because the product is Tamil-first and because the observed
   * failures were Tamil clips read as Telugu or Kannada. A Tanglish clip passes
   * under either hint: it contains Latin words, so `ta` still returns it in the
   * mixed script the speaker actually used.
   */
  let best = first;

  for (const hint of ['ta', 'en']) {
    attempts += 1;
    // A `RateLimitedError` propagates out of `callOnce` on purpose: retrying a
    // spent quota cannot succeed and would spend the next day's budget on it.
    const retried = await callOnce({ audio, language: hint });

    if (classifyTranscript(retried) === 'usable') {
      return { transcript: retried, language: hint, attempts, degraded: false };
    }

    // Keep the longest attempt, so a caller choosing to show something rather
    // than nothing has the best available text.
    if (retried.length > best.length) best = retried;
  }

  return { transcript: best, language: null, attempts, degraded: true };
};
