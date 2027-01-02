import { type NextResponse } from 'next/server';

import { ERROR_CODES } from '@/lib/utils/error';

import { failure } from './respond';

/**
 * A cap on the request body, enforced while the body is being read.
 *
 * The defect this fixes: every JSON route called `request.json()`, which parses
 * whatever arrived. A 200 MB body was buffered and parsed before any handler saw
 * it, so the cost of the attack was paid by the server and the limit was paid by
 * the memory. `Content-Length` is not a defence — it is a claim the client makes,
 * a chunked request has none, and a wrong one is not checked by `request.json()`.
 *
 * So the body is read as a stream and counted as it arrives. The first chunk that
 * crosses the cap aborts the read, which means the work is bounded by the cap
 * rather than by the body.
 *
 * The cap is per-route rather than global: a voice commit carries a transcript,
 * an MCP tool call can carry a whole conversation, and both are legitimately
 * larger than an account create. A single global number would either break the
 * large endpoints or be too generous for the small ones.
 */

/**
 * 64 KB.
 *
 * The largest JSON body this API legitimately takes is an assistant turn with its
 * history, and that is bounded by the chat schema, not by the wire. 64 KB is
 * roughly 16,000 words of JSON — far more than any request body this product
 * produces, and small enough that a parser cannot be made to do real work.
 */
export const MAX_JSON_BODY_BYTES = 64 * 1024;

export type BodyReadResult = { ok: true; body: unknown } | { ok: false; response: NextResponse };

/**
 * Reads and parses a JSON body under a byte cap.
 *
 * Returns a response rather than throwing, so a route reads:
 *
 * ```ts
 * const read = await readJsonBody(request);
 * if (!read.ok) return read.response;
 * ```
 *
 * The three failure modes are deliberately distinct, because a client fixes them
 * differently:
 *
 *   - **413** — the body was too large. The message names the cap and the actual
 *     size, so a client sending 4 MB of base64 learns why rather than seeing a
 *     connection reset.
 *   - **400** — the body was not JSON, or was empty.
 *   - **415** — the `Content-Type` was not JSON. A form-encoded POST to a JSON
 *     endpoint is a client bug, and saying so beats "must be valid JSON".
 */
export const readJsonBody = async (
  request: Request,
  maxBytes: number = MAX_JSON_BODY_BYTES
): Promise<BodyReadResult> => {
  const contentType = request.headers.get('content-type');
  if (contentType && !contentType.toLowerCase().includes('application/json')) {
    return {
      ok: false,
      response: failure(
        415,
        ERROR_CODES.VALIDATION_ERROR,
        `This endpoint takes application/json, not ${contentType}.`
      ),
    };
  }

  /**
   * An honest `Content-Length` above the cap is refused before a byte is read.
   * Not a defence on its own — a lying or absent header falls through to the
   * streamed count below — but it saves reading a body we already know we will
   * reject, and it lets the error carry the real size.
   */
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const bytes = Number(declared);
    if (Number.isFinite(bytes) && bytes > maxBytes) {
      return { ok: false, response: tooLarge(bytes, maxBytes) };
    }
  }

  const body = request.body;
  if (!body) {
    return {
      ok: false,
      response: failure(400, ERROR_CODES.VALIDATION_ERROR, 'Request body must be valid JSON'),
    };
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      total += value.byteLength;

      /**
       * Over the cap: cancel the stream and stop. Cancelling rather than
       * continuing to read is the whole point — the work done is the cap, not the
       * body. The `catch` below swallows the cancellation error a client sees as
       * a reset connection.
       */
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, response: tooLarge(total, maxBytes) };
      }

      chunks.push(value);
    }
  } catch {
    // A body that failed mid-read is a truncated or aborted request. 400, not a
    // 500: nothing on this side went wrong.
    return {
      ok: false,
      response: failure(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'The request body ended before it was complete.'
      ),
    };
  } finally {
    reader.releaseLock();
  }

  if (total === 0) {
    return {
      ok: false,
      response: failure(400, ERROR_CODES.VALIDATION_ERROR, 'Request body must be valid JSON'),
    };
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(merged);
    return { ok: true, body: JSON.parse(text) as unknown };
  } catch {
    return {
      ok: false,
      response: failure(400, ERROR_CODES.VALIDATION_ERROR, 'Request body must be valid JSON'),
    };
  }
};

const tooLarge = (bytes: number, maxBytes: number): NextResponse =>
  failure(
    413,
    ERROR_CODES.VALIDATION_ERROR,
    `That body is ${Math.ceil(bytes / 1024)} KB. Keep it under ${Math.floor(maxBytes / 1024)} KB.`
  );
