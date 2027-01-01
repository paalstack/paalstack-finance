import { createOpenAI } from '@ai-sdk/openai';
import { transcribe } from 'ai';

import { env } from '@/lib/env';
import { ExternalServiceError } from '@/lib/utils/error';

/**
 * Speech to text, for the voice capture path.
 *
 * `AI_PROVIDER` in this repo points at a chat model (OpenRouter or NVIDIA NIM),
 * and neither serves an audio transcription endpoint. So transcription is
 * configured separately, through the same OpenAI-compatible shape: Whisper on
 * OpenAI directly, or any local/proxy endpoint that speaks
 * `/v1/audio/transcriptions`.
 *
 * The prompt is the reason this is not a one-line call. Whisper conditions on
 * it, and the eval recordings showed the failure that matters: a Tamil-English
 * line comes back transliterated into the wrong script, or a rupee amount loses
 * a zero. Naming the languages and the vocabulary in the prompt measurably
 * reduces both, and it costs one string.
 */

const TRANSCRIBE_MODEL = env.TRANSCRIBE_MODEL;

/**
 * Whisper's own language hint. Left undefined it auto-detects, which is right
 * for a product that takes Tamil, English and code-switched speech in one
 * session. `TRANSCRIBE_LANGUAGE` exists for a deployment that wants to pin it.
 */
const TRANSCRIBE_PROMPT =
  'Personal finance transaction spoken in Tamil, English, or Tamil-English mix. ' +
  'Amounts are in Indian rupees, spoken in Indian digit grouping: lakh, crore, ' +
  "thousand, hundred. Keep the speaker's own words.";

export const isTranscriptionEnabled = (): boolean =>
  Boolean(env.TRANSCRIBE_API_KEY && env.TRANSCRIBE_BASE_URL);

/**
 * Transcribes one audio clip.
 *
 * `audio` is the raw bytes from the browser's MediaRecorder, which produces
 * `audio/webm` in Chrome and `audio/mp4` in Safari. The AI SDK sniffs the
 * container from the bytes themselves (`detectMediaType` in provider-utils
 * knows webm, mp4, ogg and wav), so the request does not need the client's
 * `Content-Type` and cannot be lied to by a wrong one.
 *
 * Both formats are passed through as given rather than transcoded: Whisper
 * accepts both, and a server-side ffmpeg step would add a binary dependency to
 * every deploy for no gain.
 *
 * Returns the transcript, or throws. An empty transcript is a real result (the
 * recording was unintelligible) and is returned as an empty string rather than
 * being replaced with a guess.
 */
export const transcribeAudio = async ({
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
      providerOptions: {
        openai: {
          // Whisper's `prompt` biases decoding toward this vocabulary and script.
          prompt: TRANSCRIBE_PROMPT,
          ...(language ? { language } : {}),
        },
      },
    });

    return result.text.trim();
  } catch (error) {
    throw new ExternalServiceError(
      'Transcription',
      error instanceof Error ? error.message : 'The transcription request failed.'
    );
  }
};
