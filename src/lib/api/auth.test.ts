import { describe, expect, it } from 'vitest';

import { authenticateRequest } from './auth';

/**
 * Auth is the one thing in this layer that must be right, because everything
 * else assumes it succeeded.
 *
 * The important case is a *forged* token: a JWT whose payload says `sub` is some
 * user, signed with a key the attacker chose. Verifying it with the auth server
 * rejects it. Decoding it locally would accept it and hand the attacker that
 * user's ledger, which is why this code calls `getUser(token)` rather than
 * parsing the token itself.
 *
 * These run against the real Supabase client with the placeholder URL from
 * `vitest.config.ts`, so the network call fails and the handler must treat that
 * as unauthenticated rather than crashing or, worse, passing.
 */

const jsonRequest = (headers: Record<string, string> = {}) =>
  new Request('https://example.test/api/transactions', { headers });

/** A structurally valid JWT with an arbitrary payload, signed with nothing real. */
const forgedToken = (): string => {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      sub: '00000000-0000-0000-0000-000000000001',
      email: 'victim@example.test',
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  ).toString('base64url');
  return `${header}.${payload}.not-a-real-signature`;
};

describe('authenticateRequest', () => {
  it('rejects a request with no credentials', async () => {
    const result = await authenticateRequest(jsonRequest());
    expect(result.auth).toBeNull();
    expect(result.response?.status).toBe(401);
  });

  it('rejects a forged bearer token instead of trusting its payload', async () => {
    // If this ever passes, the API is authenticating by decoding rather than
    // verifying, and any user id can be claimed by anyone.
    const result = await authenticateRequest(
      jsonRequest({ authorization: `Bearer ${forgedToken()}` })
    );
    expect(result.auth).toBeNull();
    expect(result.response?.status).toBe(401);
  });

  it('rejects a malformed bearer token', async () => {
    const result = await authenticateRequest(jsonRequest({ authorization: 'Bearer garbage' }));
    expect(result.auth).toBeNull();
    expect(result.response?.status).toBe(401);
  });

  it('does not fall back to cookies when a bad bearer token is present', async () => {
    // A bad token must be a hard failure. Falling through to the cookie jar
    // would authenticate as whoever that browser session belongs to, which on a
    // shared machine is the wrong user, silently.
    const result = await authenticateRequest(
      jsonRequest({ authorization: 'Bearer garbage', cookie: 'sb-access-token=something' })
    );
    expect(result.auth).toBeNull();
    expect(result.response?.status).toBe(401);
  });

  it('ignores a non-bearer authorization scheme', async () => {
    const result = await authenticateRequest(jsonRequest({ authorization: 'Basic dXNlcjpwYXNz' }));
    // Basic auth is not supported, so this is treated as no credentials at all.
    expect(result.auth).toBeNull();
    expect(result.response?.status).toBe(401);
  });

  it('answers with the documented error shape', async () => {
    const result = await authenticateRequest(jsonRequest());
    const body = (await result.response?.json()) as {
      success: boolean;
      error: { code: string; message: string };
    };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('UNAUTHORIZED');
    // The message must say how to authenticate, since that is the one thing a
    // client with a 401 needs to know.
    expect(body.error.message).toContain('Bearer');
  });
});
