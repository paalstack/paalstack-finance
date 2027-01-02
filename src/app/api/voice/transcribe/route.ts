import { authenticateRequest } from '@/lib/api/auth';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { failure, handleRouteError, ok } from '@/lib/api/respond';
import { env } from '@/lib/env';
import { ERROR_CODES } from '@/lib/utils/error';
import { logger } from '@/lib/utils/logger';
import { parseUtterance } from '@/lib/voice/service';
import { isTranscriptionEnabled, transcribeAudio } from '@/lib/voice/transcribe';

/**
 * POST /api/voice/transcribe
 *
 * Audio in, transcript and a guarded extraction out. Writes nothing: the caller
 * reads the extraction back to the user and only then calls `/api/voice/commit`,
 * which is what makes "did you mean ₹1,500 or ₹150?" possible at all.
 *
 * The body is the raw audio bytes, not multipart. A browser `MediaRecorder`
 * produces a `Blob` directly, so multipart would mean wrapping it in
 * `FormData` on the client and parsing it on the server to recover the same
 * bytes. The `Content-Type` header carries the MIME type the provider needs.
 */

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

/**
 * Ten megabytes. A minute of Opus speech is well under one, so anything larger
 * is a misconfigured client or a probe. Capped before the provider call, so an
 * oversized upload cannot become a provider bill.
 */
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;

export const POST = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  if (!isTranscriptionEnabled()) {
    return failure(
      503,
      ERROR_CODES.EXTERNAL_SERVICE_ERROR,
      'Voice capture is not configured. Set TRANSCRIBE_BASE_URL and TRANSCRIBE_API_KEY.'
    );
  }

  const audio = new Uint8Array(await request.arrayBuffer());

  if (audio.byteLength === 0) {
    return failure(422, ERROR_CODES.VALIDATION_ERROR, 'The recording was empty.');
  }

  if (audio.byteLength > MAX_AUDIO_BYTES) {
    const megabytes = Math.round(audio.byteLength / 1024 / 1024);
    return failure(
      413,
      ERROR_CODES.VALIDATION_ERROR,
      `That recording is ${megabytes} MB. Keep it under ${MAX_AUDIO_BYTES / 1024 / 1024} MB, which is several minutes of speech.`
    );
  }

  try {
    const result = await transcribeAudio({
      audio,
      language: env.TRANSCRIBE_LANGUAGE,
    });

    /**
     * An empty transcript is a result, not an error.
     *
     * It means the recording was unintelligible. Returning an empty string lets
     * the UI say "I did not catch that" and ask for a repeat. Filling the gap
     * with a plausible sentence is how a wrong amount reaches the ledger, and it
     * is the failure the eval recordings exist to catch.
     *
     * `degraded` is the second case worth naming: every attempt came back in a
     * script this product does not serve, so the text is a misdetection rather
     * than the speaker's words. It is returned with the flag set so the UI can
     * ask for a repeat instead of parsing Kannada for a rupee amount.
     */
    if (!result.transcript || result.degraded) {
      return ok({
        transcript: result.degraded ? '' : result.transcript,
        parsed: null,
        degraded: result.degraded,
        attempts: result.attempts,
      });
    }

    const parsed = await parseUtterance({
      userId: auth.user.id,
      utterance: result.transcript,
    });

    return ok({
      transcript: result.transcript,
      parsed,
      detectedLanguage: result.language,
      attempts: result.attempts,
      degraded: false,
    });
  } catch (error) {
    logger.error('Voice transcription failed', {
      userId: auth.user.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return handleRouteError(error);
  }
};
