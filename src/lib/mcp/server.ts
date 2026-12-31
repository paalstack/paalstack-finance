import { McpServer } from '@modelcontextprotocol/server';

import { normaliseScopes, type McpPrincipal } from './tokens';
import { createReadTools, toolResult, type FinanceTool } from './tools';
import { canWrite, createWriteTools } from './write-tools';

/**
 * Builds a fresh MCP server for one verified caller.
 *
 * A new instance per request, which the SDK is built for: `createMcpHandler`
 * calls the factory once per HTTP request and never reuses an instance across
 * two. That is what makes closing over `userId` safe. A module-level server
 * shared between requests would leak one caller's identity into another's tool
 * call, and the leak would look like a data bug rather than an auth bug.
 *
 * A read-only token does not get the write tool registered at all. That is a
 * second layer under `assertScope`, not a replacement for it: the tool checks the
 * scope itself on every call, so a registration bug cannot become a write. The
 * reason to gate here as well is that `tools/list` is what an assistant shows a
 * user, and advertising a write capability the token cannot use invites the model
 * to try it and fail in front of them.
 */

export type McpServerIdentity = {
  /** The verified user every tool is closed over. */
  userId: string;
  /** The token that proved it, so a tool can attribute a write if it needs to. */
  tokenId: string;
  scopes: string[];
};

/**
 * The identity as the write path wants it.
 *
 * `normaliseScopes` rather than a cast: the scopes arrived over the wire and were
 * already narrowed once, but re-narrowing here means a value that slipped through
 * can only ever grant fewer rights, never more.
 */
const principalOf = (identity: McpServerIdentity): McpPrincipal => ({
  tokenId: identity.tokenId,
  userId: identity.userId,
  scopes: normaliseScopes(identity.scopes),
});

/** Registers one tool definition on a server. */
const register = (server: McpServer, tool: FinanceTool, mutating: boolean): void => {
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: {
        // Declared honestly per tool. A client uses this to decide whether to
        // warn before calling, so claiming every tool is read-only would make the
        // one write silent.
        readOnlyHint: !mutating,
        // `add_transaction` adds a row and shifts a balance but destroys nothing,
        // so it is not destructive. A future delete tool would be.
        destructiveHint: mutating ? false : undefined,
        // Nothing here reaches outside this database, so a client can tell the
        // user the assistant is not fetching from the web.
        openWorldHint: false,
      },
    },
    async (input: unknown) => toolResult(await tool.execute(input as never))
  );
};

/** A server carrying the tools this identity may use, bound to one user. */
export const createFinanceMcpServer = (identity: McpServerIdentity): McpServer => {
  const server = new McpServer({
    name: 'paalstack-finance',
    version: '0.2.0',
  });

  for (const tool of createReadTools(identity.userId)) {
    register(server, tool, false);
  }

  if (canWrite(identity.scopes)) {
    for (const tool of createWriteTools(principalOf(identity))) {
      register(server, tool, true);
    }
  }

  return server;
};
