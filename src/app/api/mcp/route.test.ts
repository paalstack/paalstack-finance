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

const handlerFetchMock = vi.fn(
  async () => new Response('{"jsonrpc":"2.0","id":1}', { status: 200 })
);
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
