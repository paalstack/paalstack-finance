// @vitest-environment node

import { describe, expect, it } from 'vitest';

import { readJsonBody } from './body';

/**
 * The cap is the only thing between a JSON route and an unbounded body.
 *
 * `request.json()` parsed whatever arrived, so a client could make the server
 * buffer and parse a body of any size before a handler saw it. These pin the
 * three things that make the replacement real: the streamed count stops reading at
 * the cap, an honest `Content-Length` is refused before a byte is read, and a body
 * exactly at the cap is still accepted (an off-by-one here would reject
 * legitimate payloads at the boundary).
 *
 * The assertions are written without `if (read.ok)` narrowing. Vitest's lint rules
 * reject `expect` inside a conditional, and rightly: a branch that does not run
 * turns an assertion into a silent pass. Instead each failure case asserts the
 * status and the envelope together through one helper, so a shape change fails
 * loudly rather than skipping.
 */

const jsonRequest = (body: string, headers: Record<string, string> = {}) =>
  new Request('https://example.test/api/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });

/**
 * Asserts a read failed with `status` and the standard error envelope, returning
 * the message so a caller can check what it says.
 *
 * `expect(...)` lives in the test body rather than only in this helper, because
 * Vitest's `expect-expect` rule reads a test's own body and a helper it cannot
 * follow looks like a test with no assertions. The helper returns the values and
 * the caller asserts them; that keeps the rule honest instead of suppressing it.
 */
const rejected = async (
  read: Awaited<ReturnType<typeof readJsonBody>>
): Promise<{ status: number; success: boolean; message: string }> => {
  if (read.ok) throw new Error('Expected the read to be rejected, but it parsed');

  const body = (await read.response.json()) as {
    success: boolean;
    error: { code: string; message: string };
  };

  return { status: read.response.status, success: body.success, message: body.error.message };
};

describe('readJsonBody', () => {
  it('parses a normal JSON body', async () => {
    const read = await readJsonBody(jsonRequest('{"name":"Groceries"}'));

    expect(read.ok).toBe(true);
    if (!read.ok) throw new Error('Expected the body to parse');
    expect(read.body).toEqual({ name: 'Groceries' });
  });

  it('accepts a body exactly at the cap', async () => {
    // `{"a":"..."}` padded so the byte count lands exactly on the limit.
    const payload = `{"a":"${'x'.repeat(1024 - 8)}"}`;
    expect(Buffer.byteLength(payload)).toBe(1024);

    const read = await readJsonBody(jsonRequest(payload), 1024);
    expect(read.ok).toBe(true);
  });

  it('refuses a body one byte over the cap with 413', async () => {
    const payload = `{"a":"${'x'.repeat(1025 - 8)}"}`;
    expect(Buffer.byteLength(payload)).toBe(1025);

    const read = await readJsonBody(jsonRequest(payload), 1024);
    const outcome = await rejected(read);

    expect(outcome.status).toBe(413);
    expect(outcome.success).toBe(false);
    // The message names the cap, so a client learns the limit rather than getting
    // a reset connection.
    expect(outcome.message).toContain('1 KB');
  });

  it('refuses an oversized declared Content-Length before reading', async () => {
    // No body at all: the decision must come from the header alone, which is what
    // stops the server paying for a transfer it will reject.
    const request = new Request('https://example.test/api/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '99999999' },
    });

    const read = await readJsonBody(request, 1024);
    const outcome = await rejected(read);

    expect(outcome.status).toBe(413);
    expect(outcome.success).toBe(false);
  });

  it('rejects malformed JSON with 400, not 500', async () => {
    const read = await readJsonBody(jsonRequest('{not json'));
    const outcome = await rejected(read);

    expect(outcome.status).toBe(400);
    expect(outcome.success).toBe(false);
  });

  it('rejects an empty body with 400', async () => {
    const read = await readJsonBody(jsonRequest(''));
    const outcome = await rejected(read);

    expect(outcome.status).toBe(400);
    expect(outcome.success).toBe(false);
  });

  it('rejects a non-JSON content type with 415', async () => {
    const request = new Request('https://example.test/api/x', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'name=Groceries',
    });

    const read = await readJsonBody(request);
    const outcome = await rejected(read);

    expect(outcome.status).toBe(415);
    expect(outcome.success).toBe(false);
  });
});
