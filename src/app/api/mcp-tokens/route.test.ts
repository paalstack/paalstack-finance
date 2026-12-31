// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The token management surface.
 *
 * Two properties are worth more than the rest and both are asserted here:
 *
 *   1. **A token request without a session is refused.** Minting is the one
 *      operation that must never accept a `pfm_` token, or a leaked read token
 *      could be escalated into a write token by its holder.
 *   2. **The list never carries a hash.** The settings screen shows `pfm_a3f9…`
 *      and an expiry; anything that returns `tokenHash` is one screenshot away
 *      from being useless.
 */

const mintTokenMock = vi.fn();
const listTokensMock = vi.fn();
const revokeTokenMock = vi.fn();

vi.mock('@/lib/mcp/tokens', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/mcp/tokens');
  return {
    ...actual,
    mintToken: (...args: unknown[]) => mintTokenMock(...args),
    listTokens: (...args: unknown[]) => listTokensMock(...args),
    revokeToken: (...args: unknown[]) => revokeTokenMock(...args),
  };
});

const USER_ID = '11111111-1111-4111-8111-111111111111';
const TOKEN_ID = '22222222-2222-4222-8222-222222222222';

const authenticateMock = vi.fn();
vi.mock('@/lib/api/auth', () => ({
  authenticateRequest: (...args: unknown[]) => authenticateMock(...args),
  withUser: async (_auth: unknown, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('@/lib/api/rate-limit', () => ({
  enforceRateLimit: () => null,
}));

const { GET, POST } = await import('./route');
const { DELETE } = await import('./[id]/route');

const request = (body?: unknown) =>
  new Request('https://example.test/api/mcp-tokens', {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const authed = () =>
  authenticateMock.mockResolvedValue({
    auth: { user: { id: USER_ID, email: 'a@example.test' }, accessToken: 'token' },
    response: null,
  });

beforeEach(() => {
  mintTokenMock.mockReset();
  listTokensMock.mockReset();
  revokeTokenMock.mockReset();
  authenticateMock.mockReset();
});

describe('GET /api/mcp-tokens', () => {
  it('refuses an unauthenticated caller', async () => {
    authenticateMock.mockResolvedValue({
      auth: null,
      response: new Response('{}', { status: 401 }),
    });

    const response = await GET(request());
    expect(response.status).toBe(401);
    expect(listTokensMock).not.toHaveBeenCalled();
  });

  it("returns the caller's tokens", async () => {
    authed();
    listTokensMock.mockResolvedValue([
      {
        id: TOKEN_ID,
        name: 'Claude Desktop',
        prefix: 'pfm_abcd',
        scopes: ['read'],
        lastUsedAt: null,
        expiresAt: new Date('2027-03-31T00:00:00.000Z'),
        revokedAt: null,
        createdAt: new Date('2026-12-31T00:00:00.000Z'),
        isActive: true,
      },
    ]);

    const response = await GET(request());
    const body = (await response.json()) as {
      data: { tokens: { prefix: string; isActive: boolean }[] };
    };

    expect(response.status).toBe(200);
    expect(body.data.tokens).toHaveLength(1);
    expect(body.data.tokens[0]?.prefix).toBe('pfm_abcd');
    expect(listTokensMock).toHaveBeenCalledWith(USER_ID);
  });

  it('never returns a hash or a plaintext token', async () => {
    authed();
    listTokensMock.mockResolvedValue([
      {
        id: TOKEN_ID,
        name: 'x',
        prefix: 'pfm_abcd',
        scopes: ['read'],
        lastUsedAt: null,
        expiresAt: new Date(),
        revokedAt: null,
        createdAt: new Date(),
        isActive: true,
      },
    ]);

    const response = await GET(request());
    const text = await response.text();

    expect(text).not.toMatch(/tokenHash|token_hash/i);
    expect(text).not.toMatch(/pfm_[A-Za-z0-9_-]{43}/);
  });
});

describe('POST /api/mcp-tokens', () => {
  it('refuses an unauthenticated caller without minting', async () => {
    authenticateMock.mockResolvedValue({
      auth: null,
      response: new Response('{}', { status: 401 }),
    });

    const response = await POST(request({ name: 'x' }));
    expect(response.status).toBe(401);
    expect(mintTokenMock).not.toHaveBeenCalled();
  });

  it('mints with read only by default', async () => {
    authed();
    mintTokenMock.mockResolvedValue({
      token: 'pfm_secret',
      id: TOKEN_ID,
      name: 'Claude Desktop',
      prefix: 'pfm_secr',
      scopes: ['read'],
      expiresAt: new Date('2027-03-31T00:00:00.000Z'),
    });

    const response = await POST(request({ name: 'Claude Desktop' }));
    const body = (await response.json()) as { data: { token: string; scopes: string[] } };

    expect(response.status).toBe(201);
    expect(body.data.token).toBe('pfm_secret');
    expect(body.data.scopes).toEqual(['read']);

    const [, input] = mintTokenMock.mock.calls[0] as [string, { scopes: string[] }];
    expect(input.scopes).toEqual(['read']);
  });

  it('passes write through when asked', async () => {
    authed();
    mintTokenMock.mockResolvedValue({
      token: 'pfm_secret',
      id: TOKEN_ID,
      name: 'Cursor',
      prefix: 'pfm_secr',
      scopes: ['read', 'write'],
      expiresAt: new Date(),
    });

    await POST(request({ name: 'Cursor', scopes: ['read', 'write'] }));
    const [, input] = mintTokenMock.mock.calls[0] as [string, { scopes: string[] }];
    expect(input.scopes).toEqual(['read', 'write']);
  });

  it('returns the plaintext exactly once, with usage guidance', async () => {
    authed();
    mintTokenMock.mockResolvedValue({
      token: 'pfm_secret',
      id: TOKEN_ID,
      name: 'x',
      prefix: 'pfm_secr',
      scopes: ['read'],
      expiresAt: new Date(),
    });

    const response = await POST(request({ name: 'x' }));
    const body = (await response.json()) as { data: { usage: string } };
    expect(body.data.usage).toMatch(/cannot be shown again/i);
  });

  it('refuses a blank name before minting', async () => {
    authed();
    const response = await POST(request({ name: '   ' }));

    expect(response.status).toBe(422);
    expect(mintTokenMock).not.toHaveBeenCalled();
  });

  it('refuses an unknown scope', async () => {
    authed();
    const response = await POST(request({ name: 'x', scopes: ['admin'] }));

    expect(response.status).toBe(422);
    expect(mintTokenMock).not.toHaveBeenCalled();
  });

  it('refuses an out-of-range ttl', async () => {
    authed();
    const response = await POST(request({ name: 'x', ttlDays: 5000 }));

    expect(response.status).toBe(422);
    expect(mintTokenMock).not.toHaveBeenCalled();
  });

  it('refuses a body that is not JSON', async () => {
    authed();
    const response = await POST(
      new Request('https://example.test/api/mcp-tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'not json',
      })
    );

    expect(response.status).toBe(400);
    expect(mintTokenMock).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/mcp-tokens/[id]', () => {
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

  it('refuses an unauthenticated caller', async () => {
    authenticateMock.mockResolvedValue({
      auth: null,
      response: new Response('{}', { status: 401 }),
    });

    const response = await DELETE(request(), ctx(TOKEN_ID));
    expect(response.status).toBe(401);
    expect(revokeTokenMock).not.toHaveBeenCalled();
  });

  it('rejects a malformed id before any query', async () => {
    authed();
    const response = await DELETE(request(), ctx('not-a-uuid'));

    expect(response.status).toBe(422);
    expect(revokeTokenMock).not.toHaveBeenCalled();
  });

  it('revokes and reports revoked, not deleted', async () => {
    authed();
    revokeTokenMock.mockResolvedValue({ id: TOKEN_ID });

    const response = await DELETE(request(), ctx(TOKEN_ID));
    const body = (await response.json()) as { data: { id: string; revoked: boolean } };

    expect(response.status).toBe(200);
    expect(body.data).toEqual({ id: TOKEN_ID, revoked: true });
    expect(revokeTokenMock).toHaveBeenCalledWith(USER_ID, TOKEN_ID);
  });

  it('answers 404 for a token the caller does not own', async () => {
    authed();
    const { NotFoundError } = await import('@/lib/utils/error');
    revokeTokenMock.mockRejectedValue(new NotFoundError('Token'));

    const response = await DELETE(request(), ctx(TOKEN_ID));
    expect(response.status).toBe(404);
  });
});
