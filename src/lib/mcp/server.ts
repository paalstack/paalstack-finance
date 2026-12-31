import { McpServer } from '@modelcontextprotocol/server';

import { createReadTools, toolResult, type FinanceTool } from './tools';

/**
 * Builds a fresh MCP server for one verified caller.
 *
 * A new instance per request, which the SDK is built for: `createMcpHandler`
 * calls the factory once per HTTP request and never reuses an instance across
 * two. That is what makes closing over `userId` safe. A module-level server
 * shared between requests would leak one caller's identity into another's tool
 * call, and the leak would look like a data bug rather than an auth bug.
 *
 * Only read tools are registered here. The write tool lands in T7 with its own
 * scope check, and keeping it out until then means this server cannot move money
 * even if it is deployed early.
 */

export type McpServerIdentity = {
  userId: string;
  scopes: string[];
};

/** Registers one tool definition on a server. */
const register = (server: McpServer, tool: FinanceTool): void => {
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: {
        // Every tool here reads. Declaring it lets a client present the
        // capability honestly instead of warning on each call.
        readOnlyHint: true,
        // Nothing here reaches outside this database, so a client can tell the
        // user the assistant is not fetching from the web.
        openWorldHint: false,
      },
    },
    async (input: unknown) => toolResult(await tool.execute(input as never))
  );
};

/** A server carrying the six read tools, bound to one user. */
export const createFinanceMcpServer = (identity: McpServerIdentity): McpServer => {
  const server = new McpServer({
    name: 'paalstack-finance',
    version: '0.1.0',
  });

  for (const tool of createReadTools(identity.userId)) {
    register(server, tool);
  }

  return server;
};
