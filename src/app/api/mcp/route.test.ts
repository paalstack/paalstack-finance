// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The route's contract with an anonymous caller.
 *
 * Two things must hold and neither is visible from the SDK's behaviour, because
 * the SDK performs no authentication: a request without a token is refused, and
 * the transport is never invoked. The second is the one that matters. A handler
 * reached without a verified identity would build a server with no user, so the
 * test asserts the factory was never called rather than only checking the status.
 */

/**
 * Records the request scope in effect at the moment the transport was entered.
 *
 * The write path (`createTransactionAction` -> `assertAuthWrite` -> `requireAuth`)
 * resolves the caller from that scope. A route that delegates without one leaves
 * every write unauthenticated, and the read tools would not notice because they
 * take a userId directly. That is exactly the defect this variable exists to
 * catch, and it was found by running a write, not by a unit test.
 */
let scopeAtFetch: ReturnType<typeof currentRequestScope> = undefined;

const handlerFetchMock = vi.fn(async () => {
  scopeAtFetch = currentRequestScope();
  return new Response('{"jsonrpc":"2.0","id":1}', { status: 200 });
});
const factoryMock = vi.fn();

vi.mock('@modelcontextprotocol/server', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@modelcontextprotocol/server');
  return {
    ...actual,
    createMcpHandler: (factory: unknown, options?: unknown) => {
      factoryMock.mockImplementation(factory as () => unknown);
      void options;
      return {
        fetch: handlerFetchMock,
        close: async () => undefined,
        notify: {},
        bus: {},
      };
    },
  };
});

const verifyTokenMock = vi.fn();
vi.mock('@/lib/mcp/tokens', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/mcp/tokens');
  return {
    ...actual,
    verifyToken: (...args: unknown[]) => verifyTokenMock(...args),
    touchLastUsed: async () => undefined,
  };
});

const { currentRequestScope } = await import('@/lib/auth/request-scope');
const route = await import('./route');

const mcpRequest = (headers: Record<string, string> = {}) =>
  new Request('https://example.test/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });

beforeEach(() => {
  handlerFetchMock.mockClear();
  factoryMock.mockClear();
  verifyTokenMock.mockReset();
  scopeAtFetch = undefined;
});

describe('POST /api/mcp without credentials', () => {
  it('answers 401', async () => {
    const response = await route.POST(mcpRequest());
    expect(response.status).toBe(401);
  });

  it('answers with the error envelope, not a bare string', async () => {
    const response = await route.POST(mcpRequest());
    const body = (await response.json()) as { success: boolean; error: { code: string } };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('UNAUTHORIZED');
  });

  it('never invokes the transport', async () => {
    // The whole security model in one assertion: unauthenticated input must not
    // reach the SDK, because the SDK would serve it.
    await route.POST(mcpRequest());
    expect(handlerFetchMock).not.toHaveBeenCalled();
  });

  it('never builds a server', async () => {
    await route.POST(mcpRequest());
    expect(factoryMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/mcp with a bad token', () => {
  it('answers 401 and does not reach the transport', async () => {
    verifyTokenMock.mockResolvedValue({ ok: false, reason: 'unknown' });

    const response = await route.POST(mcpRequest({ authorization: 'Bearer pfm_bad' }));

    expect(response.status).toBe(401);
    expect(handlerFetchMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/mcp with a good token', () => {
  it('delegates to the transport with the verified identity', async () => {
    verifyTokenMock.mockResolvedValue({
      ok: true,
      principal: {
        tokenId: '22222222-2222-4222-8222-222222222222',
        userId: '11111111-1111-4111-8111-111111111111',
        scopes: ['read'],
      },
    });

    const response = await route.POST(mcpRequest({ authorization: 'Bearer pfm_good' }));

    expect(response.status).toBe(200);
    expect(handlerFetchMock).toHaveBeenCalledTimes(1);

    const call = handlerFetchMock.mock.calls[0] as unknown as [Request, { authInfo: unknown }];
    expect(call[1].authInfo).toMatchObject({
      extra: { userId: '11111111-1111-4111-8111-111111111111' },
    });
  });

  it('establishes a request scope before delegating, or every write is unauthenticated', async () => {
    verifyTokenMock.mockResolvedValue({
      ok: true,
      principal: {
        tokenId: '22222222-2222-4222-8222-222222222222',
        userId: '11111111-1111-4111-8111-111111111111',
        scopes: ['read', 'write'],
      },
    });

    await route.POST(mcpRequest({ authorization: 'Bearer pfm_good' }));

    expect(scopeAtFetch).toBeDefined();
    expect(scopeAtFetch?.verifiedBy).toBe('mcp-token');
    expect(scopeAtFetch?.user.id).toBe('11111111-1111-4111-8111-111111111111');
    // No Supabase session exists behind an MCP token, and a null here is what
    // stops `currentSupabaseClient` from quietly borrowing a cookie.
    expect(scopeAtFetch?.accessToken).toBeNull();
    expect(scopeAtFetch?.scopes).toEqual(['read', 'write']);
  });

  it('leaves no scope behind after the request, so the next one cannot inherit it', async () => {
    verifyTokenMock.mockResolvedValue({
      ok: true,
      principal: {
        tokenId: '22222222-2222-4222-8222-222222222222',
        userId: '11111111-1111-4111-8111-111111111111',
        scopes: ['read'],
      },
    });

    await route.POST(mcpRequest({ authorization: 'Bearer pfm_good' }));

    expect(currentRequestScope()).toBeUndefined();
  });
});

describe('GET and DELETE', () => {
  it('answer 405, because this endpoint is stateless', async () => {
    expect(route.GET().status).toBe(405);
    expect(route.DELETE().status).toBe(405);
  });

  it('advertise POST as the allowed method', () => {
    expect(route.GET().headers.get('allow')).toBe('POST');
  });
});
