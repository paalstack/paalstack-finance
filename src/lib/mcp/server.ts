import { McpServer } from '@modelcontextprotocol/server';

import { recordMcpCall } from './audit';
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
  /** The token that proved it, so a write can be attributed in the audit log. */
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

/**
 * Registers one tool definition on a server.
 *
 * Every call is wrapped in the audit recorder, and this is the only place it can
 * be: `registerTool` is the single choke point that every tool, read or write,
 * goes through. Recording inside each tool instead would mean nine call sites and
 * a tenth tool added later that forgets.
 *
 * The wrapper is deliberately thin. It times the call, records the outcome, and
 * re-throws so the SDK turns a failure into an `isError` result the agent can read.
 * It does not swallow, translate or reshape anything: a tool that throws must
 * still throw, or a refused write would look like a successful one.
 */
const register = (
  server: McpServer,
  tool: FinanceTool,
  mutating: boolean,
  identity: McpServerIdentity
): void => {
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
    async (input: unknown) => {
      const started = performance.now();
      const duration = () => performance.now() - started;

      try {
        const result = await tool.execute(input as never);

        /**
         * Awaited, not fire-and-forget.
         *
         * A serverless function can be frozen the instant it returns, so a
         * dangling audit insert is a row that sometimes exists. The cost is one
         * insert on a path that already did a query and a transaction, and the
         * recorder swallows its own errors, so this cannot fail the call.
         */
        await recordMcpCall({
          userId: identity.userId,
          tokenId: identity.tokenId || null,
          tool: tool.name,
          mutating,
          outcome: 'success',
          durationMs: duration(),
          args: input,
          result,
        });

        return toolResult(result);
      } catch (error) {
        await recordMcpCall({
          userId: identity.userId,
          tokenId: identity.tokenId || null,
          tool: tool.name,
          mutating,
          outcome: 'error',
          durationMs: duration(),
          args: input,
          error,
        });

        // Re-thrown untouched: the SDK formats a thrown error into an `isError`
        // result, and the message is already written for the agent to act on.
        throw error;
      }
    }
  );
};

/** A server carrying the tools this identity may use, bound to one user. */
export const createFinanceMcpServer = (identity: McpServerIdentity): McpServer => {
  const server = new McpServer({
    name: 'paalstack-finance',
    version: '0.3.0',
  });

  for (const tool of createReadTools(identity.userId)) {
    register(server, tool, false, identity);
  }

  if (canWrite(identity.scopes)) {
    for (const tool of createWriteTools(principalOf(identity))) {
      register(server, tool, true, identity);
    }
  }

  return server;
};
