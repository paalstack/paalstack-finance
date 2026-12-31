#!/usr/bin/env tsx
/**
 * End-to-end verification of the MCP endpoint against the real database.
 *
 *   pnpm tsx --env-file=.env.local scripts/verify-mcp.ts
 *
 * Needs a built app (`pnpm build`). It spawns `next start` itself, mints a real
 * token for a seeded user, and drives the endpoint with a real MCP client over
 * HTTP, because the thing under test is the wire path: token -> 401 gate ->
 * handler -> per-request server -> tool -> scoped query. A unit test with a mocked
 * transport proves the mock.
 *
 * Every token and transaction this creates is removed before it exits.
 */
import { spawn } from 'node:child_process';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { inArray } from 'drizzle-orm';

import { db } from '../src/lib/db';
import { mcpTokens } from '../src/lib/db/schema/mcp-tokens';
import { profiles } from '../src/lib/db/schema/profiles';
import { mintToken } from '../src/lib/mcp/tokens';

const PORT = 3141;
const BASE = `http://127.0.0.1:${PORT}`;

let failures = 0;
const check = (label: string, passed: boolean, detail = ''): void => {
  if (!passed) failures += 1;
  console.log(`  ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  ${detail}` : ''}`);
};

const createdNames: string[] = [];

const textOf = (result: { content?: unknown }): string => {
  const blocks = result.content as { type: string; text?: string }[] | undefined;
  const text = blocks?.[0]?.text;
  if (typeof text !== 'string') throw new Error('tool returned no text content');
  return text;
};

/** Starts `next start` and waits for the health endpoint. */
const startServer = async (): Promise<{ stop: () => void; log: string[] }> => {
  const log: string[] = [];
  const child = spawn('pnpm', ['start', '-p', String(PORT)], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NODE_ENV: 'production' },
  });
  child.stdout.on('data', (b: Buffer) => log.push(b.toString()));
  child.stderr.on('data', (b: Buffer) => log.push(b.toString()));

  for (let i = 0; i < 120; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.status < 500) break;
    } catch {
      // not up yet
    }
  }

  return {
    log,
    stop: () => {
      child.kill('SIGTERM');
    },
  };
};

const connect = async (token: string): Promise<Client> => {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/api/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'verify-mcp', version: '0.0.1' }, { capabilities: {} });
  await client.connect(transport);
  return client;
};

const main = async (): Promise<void> => {
  const users = await db.select({ id: profiles.id, email: profiles.email }).from(profiles).limit(2);

  if (users.length < 2) {
    console.log(`need two profiles; found ${users.length}`);
    process.exit(1);
  }

  const [alice, bob] = users as [(typeof users)[number], (typeof users)[number]];
  console.log(`users: ${alice.email} / ${bob.email}\n`);

  const server = await startServer();

  const aliceToken = await mintToken(alice.id, { name: `verify-mcp-${Date.now()}` });
  createdNames.push(aliceToken.name);
  const bobToken = await mintToken(bob.id, { name: `verify-mcp-bob-${Date.now()}` });
  createdNames.push(bobToken.name);

  try {
    // ── the gate ────────────────────────────────────────────────────────────
    console.log('the 401 gate');

    const noToken = await fetch(`${BASE}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    check('a request with no token is 401', noToken.status === 401, `${noToken.status}`);

    const badToken = await fetch(`${BASE}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer pfm_notarealtoken' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    check('a malformed token is 401', badToken.status === 401, `${badToken.status}`);

    // ── connect and list ────────────────────────────────────────────────────
    console.log('\nconnect with a real token');
    const client = await connect(aliceToken.token);
    check('the client connected', true);

    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    check('exactly six tools are exposed', names.length === 6, `${names.length}`);
    check(
      'the names are the six reads',
      JSON.stringify(names) ===
        JSON.stringify([
          'get_accounts',
          'get_budget_status',
          'get_categories',
          'get_spending_summary',
          'get_transaction',
          'get_transactions',
        ]),
      names.join(',')
    );
    check(
      'every tool is declared read-only',
      listed.tools.every((t) => t.annotations?.readOnlyHint === true)
    );

    // ── the tools return this user's data ───────────────────────────────────
    console.log('\nread tools');
    const accounts = JSON.parse(
      textOf(await client.callTool({ name: 'get_accounts', arguments: {} }))
    ) as {
      accounts: { id: string; balance: number; currency: string }[];
    };
    check(
      'get_accounts returns accounts',
      accounts.accounts.length > 0,
      `${accounts.accounts.length}`
    );
    check(
      'every balance is a number, not a numeric string',
      accounts.accounts.every((a) => typeof a.balance === 'number')
    );

    const categories = JSON.parse(
      textOf(await client.callTool({ name: 'get_categories', arguments: {} }))
    ) as { categories: { id: string; name: string; isSystem: boolean }[] };
    check(
      'get_categories returns categories',
      categories.categories.length > 0,
      `${categories.categories.length}`
    );
    check(
      'the seeded system categories are present',
      categories.categories.some((c) => c.isSystem)
    );

    const txns = JSON.parse(
      textOf(await client.callTool({ name: 'get_transactions', arguments: { limit: 5 } }))
    ) as {
      transactions: { id: string; date: string }[];
      nextCursor: string | null;
      hasNextPage: boolean;
    };
    check('get_transactions returns a page', Array.isArray(txns.transactions));
    check(
      'the page respects the limit',
      txns.transactions.length <= 5,
      `${txns.transactions.length}`
    );
    check('it reports whether another page exists', typeof txns.hasNextPage === 'boolean');

    const first = txns.transactions[0];
    if (first) {
      const one = JSON.parse(
        textOf(await client.callTool({ name: 'get_transaction', arguments: { id: first.id } }))
      ) as { id: string };
      check('get_transaction returns the row by id', one.id === first.id);
    }

    const summary = JSON.parse(
      textOf(await client.callTool({ name: 'get_spending_summary', arguments: {} }))
    ) as {
      totalIncome: number;
      totalExpenses: number;
      netSavings: number;
      byCategory: unknown[];
      monthlyTrend: unknown[];
      period: { from: string; to: string };
    };
    check(
      'get_spending_summary defaults to a month range',
      /^\d{4}-\d{2}-\d{2}$/.test(summary.period.from)
    );
    check(
      'netSavings is income minus expenses',
      Math.abs(summary.netSavings - (summary.totalIncome - summary.totalExpenses)) < 0.01
    );
    check('it includes a category breakdown', Array.isArray(summary.byCategory));
    check('it includes a monthly trend', Array.isArray(summary.monthlyTrend));

    const budgets = JSON.parse(
      textOf(await client.callTool({ name: 'get_budget_status', arguments: {} }))
    ) as { budgets: unknown[] };
    check('get_budget_status returns a list', Array.isArray(budgets.budgets));

    // ── a not-found id is an error, not an empty result ─────────────────────
    console.log('\nnot found');
    const missing = await client.callTool({
      name: 'get_transaction',
      arguments: { id: '99999999-9999-4999-8999-999999999999' },
    });
    check('an unknown id is an error result', missing.isError === true);

    // ── isolation ───────────────────────────────────────────────────────────
    console.log('\nisolation');
    const bobClient = await connect(bobToken.token);
    const bobAccounts = JSON.parse(
      textOf(await bobClient.callTool({ name: 'get_accounts', arguments: {} }))
    ) as { accounts: { id: string }[] };
    const aliceAccountIds = new Set(accounts.accounts.map((a) => a.id));
    const overlap = bobAccounts.accounts.filter((a) => aliceAccountIds.has(a.id));
    check(
      "bob's account list contains none of alice's accounts",
      overlap.length === 0,
      `${overlap.length} shared`
    );

    const probe = txns.transactions[0];
    if (probe) {
      const foreign = await bobClient.callTool({
        name: 'get_transaction',
        arguments: { id: probe.id },
      });
      check("bob cannot read alice's transaction by id", foreign.isError === true);
    }

    await bobClient.close();

    // ── revoked mid-session ─────────────────────────────────────────────────
    console.log('\nrevocation');
    const { revokeToken } = await import('../src/lib/mcp/tokens');
    await revokeToken(alice.id, aliceToken.id);
    const afterRevoke = await fetch(`${BASE}/api/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${aliceToken.token}`,
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    check(
      'a revoked token is refused on the next call',
      afterRevoke.status === 401,
      `${afterRevoke.status}`
    );

    await client.close();
  } finally {
    server.stop();
    await new Promise((r) => setTimeout(r, 800));

    const removed = await db
      .delete(mcpTokens)
      .where(inArray(mcpTokens.name, createdNames))
      .returning({ id: mcpTokens.id });
    console.log(`\ncleanup: removed ${removed.length} token(s)`);

    const leftovers = await db
      .select({ id: mcpTokens.id })
      .from(mcpTokens)
      .where(inArray(mcpTokens.name, createdNames));
    check('no tokens left behind', leftovers.length === 0);
  }

  console.log(`\n${failures === 0 ? 'all checks passed' : `${failures} CHECK(S) FAILED`}`);

  /**
   * Exit explicitly.
   *
   * Two handles keep this process alive after the work is done: the Drizzle pool
   * and the child `next start`. Leaving them to close on their own meant the
   * script printed a correct result and then hung, so a caller could not tell a
   * pass from a stall. `process.exitCode` alone does not help; the loop has to
   * end. Nothing is pending here, so exiting is safe.
   */
  process.exit(failures === 0 ? 0 : 1);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
