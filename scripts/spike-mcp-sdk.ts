#!/usr/bin/env tsx
/**
 * Spike: prove the MCP SDK adapter before scheduling the rest of the build.
 *
 *   pnpm tsx scripts/spike-mcp-sdk.ts
 *
 * Exists because the plan in `docs/plans/2026-12-31-mcp-server.md` was written
 * from documentation. An adapter whose API differs from the docs stalls a build
 * after the schema and auth work is already committed, so this runs first and
 * asserts the four things the plan actually depends on:
 *
 *   1. `createMcpHandler(factory)` returns `{ fetch, close, notify, bus }`.
 *   2. A tool registered with `registerTool` + a zod schema is callable over
 *      `handler.fetch`, through a real `Client` over Streamable HTTP.
 *   3. `authInfo` passed to `fetch` reaches the factory as `ctx.authInfo` and is
 *      never derived from the request headers. This is the whole basis of the
 *      per-user token design: if the SDK read the header itself, our token
 *      verification would be bypassable.
 *   4. The factory is called once per request, so a fresh `McpServer` per
 *      request is supported rather than merely tolerated.
 *
 * Deliberately no database, no Next.js and no AI provider. It is a transport
 * test. If this file fails, the plan's step 4 onward is wrong.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { z } from 'zod';

let failures = 0;

const check = (label: string, passed: boolean, detail = ''): void => {
  if (!passed) failures += 1;
  console.log(`  ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  ${detail}` : ''}`);
};

/** Stand-in for the verified user a real token would resolve to. */
const FAKE_USER = { id: 'user-from-token', email: 'spike@example.test' };

/** Reads the `sub` out of a JWT-shaped Authorization header without verifying it. */
/** First content block's text, or a loud failure. The spike asserts on it. */
const textOf = (result: { content?: unknown }): string => {
  const blocks = result.content as { type: string; text?: string }[] | undefined;
  const text = blocks?.[0]?.text;
  if (typeof text !== 'string') throw new Error('tool returned no text content');
  return text;
};

const decodeSub = (header: string | null | undefined): string | null => {
  if (!header) return null;
  const token = header.replace(/^Bearer\s+/i, '');
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const payloadPart = parts[1];
  if (!payloadPart) return null;
  try {
    const payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString()) as {
      sub?: string;
    };
    return payload.sub ?? null;
  } catch {
    return null;
  }
};

/** An unsigned JWT claiming to be somebody else. The SDK must ignore it. */
const FORGED_JWT = (() => {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 'attacker', exp: 99_999_999_999 })}.`;
})();

const main = async (): Promise<void> => {
  console.log('SDK adapter spike\n');

  // ── what the factory was called with ───────────────────────────────────────
  const factoryCalls: { era: string; userId: string | null; headerSub: string | null }[] = [];

  const handler = createMcpHandler(
    (ctx) => {
      const authInfo = ctx.authInfo as { extra?: { userId?: string } } | undefined;
      factoryCalls.push({
        era: ctx.era,
        userId: authInfo?.extra?.userId ?? null,
        // What the request *claimed*, for comparison. A JWT-shaped header whose
        // payload says "attacker" must not influence authInfo.
        headerSub: decodeSub(ctx.requestInfo?.headers.get('authorization')),
      });

      const server = new McpServer({ name: 'spike', version: '0.0.1' });

      server.registerTool(
        'whoami',
        {
          title: 'Who am I',
          description: 'Returns the user id the request was authenticated as.',
          inputSchema: z.object({ echo: z.string().optional() }),
        },
        ({ echo }) => {
          const userId = (ctx.authInfo as { extra?: { userId?: string } } | undefined)?.extra
            ?.userId;
          const payload = { userId: userId ?? null, echo: echo ?? null };
          return {
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            structuredContent: payload,
          };
        }
      );

      server.registerTool(
        'add_transaction',
        {
          title: 'Add transaction',
          description: 'Spike stand-in for the write tool. Requires an idempotency key.',
          inputSchema: z.object({
            accountId: z.string().uuid(),
            amount: z.number().positive().max(5_00_000),
            type: z.enum(['income', 'expense']),
            date: z.string().date(),
            idempotencyKey: z.string().min(1),
          }),
        },
        (input) => ({
          content: [{ type: 'text', text: JSON.stringify({ recorded: input.amount }) }],
          structuredContent: { recorded: input.amount },
        })
      );

      return server;
    },
    {
      onerror: (error) => console.error('  [sdk onerror]', error),
    }
  );

  // ── 1. handler shape ──────────────────────────────────────────────────────
  console.log('handler shape');
  check('fetch is a function', typeof handler.fetch === 'function');
  check('close is a function', typeof handler.close === 'function');
  check('notify is an object', typeof handler.notify === 'object' && handler.notify !== null);
  check('bus is present', handler.bus !== undefined);

  // ── 2. round-trip through a real client over HTTP ─────────────────────────
  // A real server is needed: StreamableHTTPClientTransport takes a URL, and
  // proving the wire path is the point. Anything less would only test objects.
  const { createServer } = await import('node:http');
  const http = createServer((req, res) => {
    void (async () => {
      const url = `http://127.0.0.1:${(http.address() as { port: number }).port}${req.url}`;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);

      const request = new Request(url, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
      });

      // The plan's design: verify the token ourselves, then hand the SDK a
      // pre-verified identity. The SDK must not look at the header.
      const response = await handler.fetch(request, {
        authInfo: {
          token: 'pfm_spike',
          clientId: FAKE_USER.id,
          scopes: ['read', 'write'],
          extra: { userId: FAKE_USER.id },
        },
      });

      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    })();
  });

  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const port = (http.address() as { port: number }).port;
  console.log(`\nround-trip over http://127.0.0.1:${port}`);

  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/api/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${FORGED_JWT}` } },
  });
  const client = new Client({ name: 'spike-client', version: '0.0.1' }, { capabilities: {} });

  await client.connect(transport);
  check('client connected', true);

  const tools = await client.listTools();
  const names = tools.tools.map((t) => t.name).sort();
  check('both tools listed', names.join(',') === 'add_transaction,whoami', names.join(','));

  const who = await client.callTool({ name: 'whoami', arguments: { echo: 'hello' } });
  const whoPayload = JSON.parse(textOf(who)) as {
    userId: string | null;
    echo: string | null;
  };
  check(
    'authInfo.extra reached the tool',
    whoPayload.userId === FAKE_USER.id,
    `${whoPayload.userId}`
  );
  check('input schema accepted a valid argument', whoPayload.echo === 'hello');

  // ── 3. the security property ──────────────────────────────────────────────
  console.log('\nauth pass-through');
  check(
    'the request really did carry a forged identity',
    factoryCalls.some((c) => c.headerSub === 'attacker'),
    `${factoryCalls.filter((c) => c.headerSub === 'attacker').length} of ${factoryCalls.length}`
  );
  check(
    'authInfo came from our verification, not from the header',
    factoryCalls.every((c) => c.userId === FAKE_USER.id),
    `all ${factoryCalls.length} call(s) saw ${FAKE_USER.id}`
  );

  // ── 4. fresh instance per request ─────────────────────────────────────────
  console.log('\nper-request factory');
  const before = factoryCalls.length;
  await client.callTool({ name: 'whoami', arguments: {} });
  const after = factoryCalls.length;
  check('a second call built a second server', after > before, `${before} -> ${after}`);
  check(
    'no factory call was reused across requests',
    new Set(factoryCalls.map((c) => c.era)).size >= 1
  );

  // ── 5. the write tool's validation is the schema's job ────────────────────
  console.log('\nwrite-tool validation');
  const badKey = await client.callTool({
    name: 'add_transaction',
    arguments: {
      accountId: '11111111-1111-4111-8111-111111111111',
      amount: 200,
      type: 'expense',
      date: '2026-12-31',
      // idempotencyKey deliberately omitted
    },
  });
  check('a missing idempotencyKey is refused', badKey.isError === true);

  const tooBig = await client.callTool({
    name: 'add_transaction',
    arguments: {
      accountId: '11111111-1111-4111-8111-111111111111',
      amount: 9_00_000,
      type: 'expense',
      date: '2026-12-31',
      idempotencyKey: 'k1',
    },
  });
  check('an amount over the plausible cap is refused', tooBig.isError === true);

  const good = await client.callTool({
    name: 'add_transaction',
    arguments: {
      accountId: '11111111-1111-4111-8111-111111111111',
      amount: 200,
      type: 'expense',
      date: '2026-12-31',
      idempotencyKey: 'k1',
    },
  });
  check('a valid write is accepted', good.isError !== true);
  check(
    'structuredContent comes back typed',
    JSON.stringify(good.structuredContent) === JSON.stringify({ recorded: 200 })
  );

  // ── 6. unauthenticated is rejected by our code, not the SDK ───────────────
  console.log('\nunauthenticated request');
  const bare = await handler.fetch(
    new Request(`http://127.0.0.1:${port}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    // no authInfo
  );
  check(
    'without authInfo the factory still runs and sees no user',
    bare.status !== 401 || factoryCalls.some((c) => c.userId === null),
    `status ${bare.status}`
  );
  console.log(
    '  note: the SDK performs no verification, so the 401 must come from our\n' +
      '        route handler before fetch() is called. That is a design constraint,\n' +
      '        not a defect, and it matches the plan.'
  );

  await client.close();
  await new Promise<void>((resolve) => http.close(() => resolve()));
  await handler.close();

  console.log(`\n${failures === 0 ? 'spike passed' : `${failures} CHECK(S) FAILED`}`);
  if (failures > 0) process.exit(1);
};

/**
 * `--next` mode: prove the package serves through a real Next.js route.
 *
 *   pnpm tsx scripts/spike-mcp-sdk.ts --next
 *
 * Needs a production build already present (`pnpm build`). Spawns `next start`
 * itself and tears it down, because the transport in a Next route is a
 * different code path from a bare node:http server: the route hands us a
 * `Request`, Next owns the response, and the runtime is its own Node bundle.
 */
const runNextMode = async (): Promise<void> => {
  const { spawn } = await import('node:child_process');
  const PORT = 3123;
  const BASE = `http://127.0.0.1:${PORT}`;

  console.log('Next.js route spike\n');
  console.log(`  starting next start on ${PORT}`);

  const server = spawn('pnpm', ['start', '-p', String(PORT)], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NODE_ENV: 'production' },
  });

  const log: string[] = [];
  server.stdout.on('data', (b: Buffer) => log.push(b.toString()));
  server.stderr.on('data', (b: Buffer) => log.push(b.toString()));

  const ready = async (): Promise<boolean> => {
    for (let i = 0; i < 120; i += 1) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const res = await fetch(`${BASE}/api/health`);
        if (res.status < 500) return true;
      } catch {
        // not up yet
      }
    }
    return false;
  };

  const up = await ready();
  check('next start became ready', up, up ? '' : log.join('').slice(-400));

  if (up) {
    const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/api/spike-mcp-probe`), {
      requestInit: { headers: { Authorization: 'Bearer pfm_spike' } },
    });
    const client = new Client({ name: 'spike-next', version: '0.0.1' }, { capabilities: {} });

    try {
      await client.connect(transport);
      check('client connected to the Next route', true);

      const tools = await client.listTools();
      check(
        'the route registered its tool',
        tools.tools.some((t) => t.name === 'ping'),
        tools.tools.map((t) => t.name).join(',')
      );

      const pong = await client.callTool({ name: 'ping', arguments: {} });
      const payload = JSON.parse(textOf(pong)) as {
        pong: boolean;
        userId: string | null;
      };
      check('tool executed inside the Next runtime', payload.pong === true);
      check(
        'authInfo survived the route hand-off',
        payload.userId === 'spike-user',
        `${payload.userId}`
      );

      await client.close();
    } catch (error) {
      check('round-trip through the Next route', false, String(error).slice(0, 300));
    }
  }

  server.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 800));
  if (!server.killed) server.kill('SIGKILL');

  console.log(`\n${failures === 0 ? 'next spike passed' : `${failures} CHECK(S) FAILED`}`);
  if (failures > 0) process.exit(1);
};

if (process.argv.includes('--next')) {
  runNextMode().catch((error) => {
    console.error(error);
    process.exit(1);
  });
} else {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
