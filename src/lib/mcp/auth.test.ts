// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The gate itself.
 *
 * `createMcpHandler` does no token verification: it passes `authInfo` through and
 * never reads the Authorization header. So every property that stops an anonymous
 * caller reaching the ledger lives in `authenticateMcpRequest`, and these tests are
 * where it is pinned.
 *
 * `verifyToken` is mocked so the four rejection reasons can be produced without a
 * database. The reasons are internal only; what a caller sees is the same 401
 * every time, which is the other half of what is asserted here.
 */

const verifyTokenMock = vi.fn();
const touchLastUsedMock = vi.fn(async (_tokenId: string) => undefined);

vi.mock('./tokens', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('./tokens');
  return {
    ...actual,
    verifyToken: (token: string, now?: Date) => verifyTokenMock(token, now) as unknown,
    touchLastUsed: (tokenId: string) => touchLastUsedMock(tokenId) as unknown,
  };
});

const { authenticateMcpRequest, readBearer } = await import('./auth');

const USER_ID = '11111111-1111-4111-8111-111111111111';
const TOKEN_ID = '22222222-2222-4222-8222-222222222222';

const principal = { tokenId: TOKEN_ID, userId: USER_ID, scopes: ['read'] };

const request = (headers: Record<string, string> = {}) =>
  new Request('https://example.test/api/mcp', { method: 'POST', headers });

beforeEach(() => {
  verifyTokenMock.mockReset();
  touchLastUsedMock.mockClear();
});

describe('readBearer', () => {
  it('reads a bearer value', () => {
    expect(readBearer(request({ authorization: 'Bearer pfm_abc' }))).toBe('pfm_abc');
  });

  it('is case-insensitive on the scheme', () => {
    expect(readBearer(request({ authorization: 'bearer pfm_abc' }))).toBe('pfm_abc');
    expect(readBearer(request({ authorization: 'BEARER pfm_abc' }))).toBe('pfm_abc');
  });

  it('returns null when the header is absent', () => {
    expect(readBearer(request())).toBeNull();
  });

  it('returns null for a non-bearer scheme', () => {
    expect(readBearer(request({ authorization: 'Basic dXNlcjpwYXNz' }))).toBeNull();
  });

  it('returns null for an empty bearer value', () => {
    expect(readBearer(request({ authorization: 'Bearer    ' }))).toBeNull();
  });
});

describe('authenticateMcpRequest', () => {
  it('refuses a request with no Authorization header, without verifying anything', async () => {
    const outcome = await authenticateMcpRequest(request());

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('missing');
    expect(outcome.response.status).toBe(401);
    // The important half: no verification ran, so nothing can have been accepted.
    expect(verifyTokenMock).not.toHaveBeenCalled();
  });

  it('refuses a non-bearer scheme without verifying anything', async () => {
    const outcome = await authenticateMcpRequest(request({ authorization: 'Basic abc' }));
    expect(outcome.ok).toBe(false);
    expect(verifyTokenMock).not.toHaveBeenCalled();
  });

  it.each(['malformed', 'unknown', 'revoked', 'expired'] as const)(
    'answers 401 when the token is %s',
    async (reason) => {
      verifyTokenMock.mockResolvedValue({ ok: false, reason });

      const outcome = await authenticateMcpRequest(request({ authorization: 'Bearer pfm_x' }));

      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.response.status).toBe(401);
      expect(outcome.reason).toBe(reason);
    }
  );

  it('gives every rejection the same body, so a caller cannot tell them apart', async () => {
    const bodies: string[] = [];

    for (const reason of ['malformed', 'unknown', 'revoked', 'expired'] as const) {
      verifyTokenMock.mockResolvedValue({ ok: false, reason });
      const outcome = await authenticateMcpRequest(request({ authorization: 'Bearer pfm_x' }));
      if (!outcome.ok) bodies.push(await outcome.response.clone().text());
    }

    expect(new Set(bodies).size).toBe(1);
    // And the reason never appears in the body.
    for (const body of bodies) {
      expect(body).not.toMatch(/malformed|unknown|revoked|expired/i);
    }
  });

  it('names the scheme in WWW-Authenticate so a client knows what to send', async () => {
    const outcome = await authenticateMcpRequest(request());
    if (outcome.ok) throw new Error('expected a rejection');
    expect(outcome.response.headers.get('www-authenticate')).toMatch(/^Bearer/);
  });

  it('accepts a good token and marks the scope as token-verified', async () => {
    verifyTokenMock.mockResolvedValue({ ok: true, principal });

    const outcome = await authenticateMcpRequest(request({ authorization: 'Bearer pfm_good' }));

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.principal.userId).toBe(USER_ID);
    expect(outcome.auth.user.id).toBe(USER_ID);
    // The load-bearing field: without this, `requireAuth` falls through to the
    // cookie path and the request acts as whatever browser session was present.
    expect(outcome.auth.accessToken).toBeNull();
    expect(outcome.authInfo.extra).toMatchObject({ userId: USER_ID, tokenId: TOKEN_ID });
    expect(outcome.authInfo.scopes).toEqual(['read']);
  });

  it('never puts the presented token into authInfo', async () => {
    // `authInfo` is handed to the factory and can end up in a log line. It carries
    // the token id, not the credential.
    verifyTokenMock.mockResolvedValue({ ok: true, principal });

    const outcome = await authenticateMcpRequest(
      request({ authorization: 'Bearer pfm_supersecretvalue' })
    );
    if (!outcome.ok) throw new Error('expected success');

    expect(JSON.stringify(outcome.authInfo)).not.toContain('pfm_supersecretvalue');
    expect(outcome.authInfo.token).toBe(TOKEN_ID);
  });

  it('records last use on success and not on failure', async () => {
    verifyTokenMock.mockResolvedValue({ ok: true, principal });
    await authenticateMcpRequest(request({ authorization: 'Bearer pfm_good' }));
    expect(touchLastUsedMock).toHaveBeenCalledWith(TOKEN_ID);

    touchLastUsedMock.mockClear();
    verifyTokenMock.mockResolvedValue({ ok: false, reason: 'revoked' });
    await authenticateMcpRequest(request({ authorization: 'Bearer pfm_x' }));
    expect(touchLastUsedMock).not.toHaveBeenCalled();
  });
});
