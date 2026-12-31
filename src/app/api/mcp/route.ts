import { createMcpHandler } from '@modelcontextprotocol/server';

import { authenticateMcpRequest } from '@/lib/mcp/auth';
import { createFinanceMcpServer } from '@/lib/mcp/server';
import { logger } from '@/lib/utils/logger';

/**
 * POST /api/mcp — the MCP endpoint.
 *
 * Streamable HTTP, inside the Next app rather than as a separate service. A
 * separate process would call our own REST API over the network to reach functions
 * it could import, forwarding a credential it does not have.
 *
 * The order below is the whole security model, and it is not the SDK's:
 *
 *   1. Verify the bearer token ourselves.
 *   2. Refuse with 401 if it does not check out.
 *   3. Only then call `handler.fetch`, passing the verified identity as `authInfo`.
 *
 * Step 1 cannot be skipped or reordered. `createMcpHandler` performs no token
 * verification at all: it passes `authInfo` through to the factory and never reads
 * the Authorization header. The spike proved that by sending a forged JWT on the
 * wire and observing that `authInfo` did not change. So a request that reaches
 * `fetch` without going through `authenticateMcpRequest` is unauthenticated, and
 * this file is the only thing standing between the ledger and an anonymous caller.
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * One handler for the whole process.
 *
 * `createMcpHandler` is stateless per request: it builds a fresh server from the
 * factory each time and holds nothing between exchanges. Constructing it once is
 * therefore safe, and avoids rebuilding the transport wiring on every call. The
 * per-request identity travels in `authInfo`, not in the handler.
 */
const handler = createMcpHandler(
  (ctx) => {
    const extra = ctx.authInfo?.extra as { userId?: string } | undefined;
    const userId = extra?.userId;

    /**
     * Reaching here without a userId means `fetch` was called without going
     * through `authenticateMcpRequest`. That is a bug in this file, not a bad
     * request, so it throws rather than serving something: a server with no user
     * would either read nothing or read whatever the last scope held.
     */
    if (!userId) {
      throw new Error('MCP handler reached without a verified identity');
    }

    return createFinanceMcpServer({ userId, scopes: ctx.authInfo?.scopes ?? [] });
  },
  {
    // 2025-era clients get the stateless fallback rather than a rejection: Claude
    // Desktop and Cursor still open with the older handshake, and refusing them
    // would make the endpoint usable only by clients built after this shipped.
    legacy: 'stateless',
    onerror: (error) => logger.error(`[mcp] ${error.message}`),
  }
);

export const POST = async (request: Request): Promise<Response> => {
  const outcome = await authenticateMcpRequest(request);
  if (!outcome.ok) return outcome.response;

  try {
    return await handler.fetch(request, { authInfo: outcome.authInfo });
  } catch (error) {
    // A failure inside a tool is reported to the client by the SDK as an
    // `isError` result. Reaching this catch means the transport itself broke, and
    // the details belong in the log, not in a response an agent will paste around.
    logger.error(`[mcp] transport failure: ${error instanceof Error ? error.message : 'unknown'}`);
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'The MCP endpoint failed to handle this request.' },
        id: null,
      }),
      { status: 500, headers: { 'content-type': 'application/json' } }
    );
  }
};

/**
 * GET and DELETE are session operations in the 2025 transport.
 *
 * This deployment is stateless per request, so there is no session to stream from
 * or tear down. Answering 405 is the truthful response: inventing a stream here
 * would promise server-initiated messages this endpoint cannot deliver.
 */
export const GET = (): Response =>
  new Response('Method not allowed. This MCP endpoint is stateless; use POST.', {
    status: 405,
    headers: { allow: 'POST' },
  });

export const DELETE = GET;
