#!/usr/bin/env tsx
/**
 * Proves the MCP audit trail records what it claims, against a real database.
 *
 *   DATABASE_URL=postgres://postgres:test@localhost:55433/finance \
 *     pnpm tsx --env-file=.env.local scripts/verify-mcp-audit.ts
 *
 * Needs a build. Spawns `next start`, mints real tokens, drives the endpoint with
 * a real MCP client, and then reads the audit table directly. The unit tests cover
 * redaction and the record/drop policy; this covers the part they cannot: that the
 * wrapper in `server.ts` actually fires, that a refused call leaves a row, and that
 * a successful read leaves none.
 *
 * Refuses to run against anything that is not the disposable local database. It
 * writes users, accounts and transactions, so pointing it at production by
 * accident has to be impossible rather than unlikely.
 */
import { spawn } from 'node:child_process';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { eq, inArray } from 'drizzle-orm';

import { db } from '../src/lib/db';
import { accounts } from '../src/lib/db/schema/accounts';
import { mcpAuditLog } from '../src/lib/db/schema/mcp-audit';
import { mcpTokens } from '../src/lib/db/schema/mcp-tokens';
import { profiles } from '../src/lib/db/schema/profiles';
import { transactions } from '../src/lib/db/schema/transactions';
import { mintToken } from '../src/lib/mcp/tokens';

const url = process.env.DATABASE_URL ?? '';
if (!/^postgres(ql)?:\/\/[^@]*@(localhost|127\.0\.0\.1):55433\//.test(url)) {
  console.error(
    `Refusing to run: DATABASE_URL must point at localhost:55433 (the disposable test database).\nGot: ${url.replace(/:[^:@/]+@/, ':***@')}`
  );
  process.exit(2);
}

const PORT = 3143;
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0;
let failed = 0;
const check = (label: string, ok: boolean, detail = ''): void => {
  if (ok) {
    passed += 1;
    console.log(`  ok    ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${label}${detail ? ` -- ${detail}` : ''}`);
  }
};

const ids = {
  user: '11111111-1111-4111-8111-111111111111',
  account: '22222222-2222-4222-8222-222222222222',
} as const;

const PROBE = 'verify-mcp-audit probe';
const tokenNames: string[] = [];

const textOf = (result: { content?: unknown }): string => {
  const blocks = result.content as { type: string; text?: string }[] | undefined;
  const text = blocks?.[0]?.text;
  if (typeof text !== 'string') throw new Error('tool returned no text content');
  return text;
};

/**
 * Starts `next start` on the binary directly, not through `pnpm start`.
 *
 * `pnpm start` adds a package-resolution step before the server process even
 * exists, which on a loaded box took longer than the readiness window and made
 * the first version of this script report ECONNREFUSED against a server that
 * starts in 99ms. The binary is the thing being tested anyway.
 *
 * Readiness is a successful health response, not a fixed sleep: `next start`
 * prints "Ready" before the route handlers are compiled on first hit.
 */
const startServer = async (): Promise<{ stop: () => void }> => {
  const child = spawn('./node_modules/.bin/next', ['start', '-p', String(PORT)], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NODE_ENV: 'production' },
  });
  child.stdout.resume();
  child.stderr.resume();

  for (let i = 0; i < 240; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.status < 500) break;
    } catch {
      // not up yet
    }
  }

  return { stop: () => child.kill('SIGTERM') };
};

const connect = async (token: string): Promise<Client> => {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/api/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'verify-mcp-audit', version: '0.0.1' }, { capabilities: {} });
  await client.connect(transport);
  return client;
};

const rowsFor = async (tokenId: string) =>
  db
    .select()
    .from(mcpAuditLog)
    .where(eq(mcpAuditLog.tokenId, tokenId))
    .orderBy(mcpAuditLog.createdAt);

const cleanup = async (): Promise<void> => {
  await db.delete(mcpAuditLog).where(eq(mcpAuditLog.userId, ids.user));
  await db.delete(transactions).where(eq(transactions.userId, ids.user));
  if (tokenNames.length > 0) {
    await db.delete(mcpTokens).where(inArray(mcpTokens.name, tokenNames));
  }
  await db.delete(accounts).where(eq(accounts.userId, ids.user));
  await db.delete(profiles).where(eq(profiles.id, ids.user));
};

const seed = async (): Promise<void> => {
  await db.insert(profiles).values({
    id: ids.user,
    email: 'audit-verify@paalstack.test',
    fullName: 'Audit Verify',
    currency: 'INR',
  });

  await db.insert(accounts).values({
    id: ids.account,
    userId: ids.user,
    name: 'Audit Savings',
    type: 'savings',
    balance: '5000.00',
    currency: 'INR',
  });
};

const main = async (): Promise<void> => {
  await cleanup();
  await seed();

  const server = await startServer();

  const readToken = await mintToken(ids.user, { name: `${PROBE} read ${Date.now()}` });
  tokenNames.push(readToken.name);
  const writeToken = await mintToken(ids.user, {
    name: `${PROBE} write ${Date.now()}`,
    scopes: ['read', 'write'],
  });
  tokenNames.push(writeToken.name);

  try {
    // ── a successful read is not recorded ───────────────────────────────────
    console.log('\na successful read');
    const readClient = await connect(readToken.token);
    await readClient.callTool({ name: 'get_accounts', arguments: {} });
    await new Promise((r) => setTimeout(r, 300));

    const afterRead = await rowsFor(readToken.id);
    check(
      'leaves no audit row',
      afterRead.length === 0,
      `${afterRead.length} rows: ${afterRead.map((r) => r.tool).join(',')}`
    );

    /**
     * A refused call on the same client is a different matter. The token is
     * read-only, so the write tool is not registered at all: the SDK answers
     * `Tool not found` without reaching a tool, and that is a fact about the
     * transport rather than about the tool. No audit row is expected, and this
     * check exists to state that the gap is understood rather than accidental.
     */
    let forced = '';
    try {
      await readClient.callTool({
        name: 'add_transaction',
        arguments: {
          accountId: ids.account,
          amount: 10,
          type: 'expense',
          idempotencyKey: `forced-${Date.now()}`,
        },
      });
    } catch (error) {
      forced = error instanceof Error ? error.message : String(error);
    }
    check(
      'a forced call on a read-only token is refused',
      /not found|read-only/i.test(forced),
      forced.slice(0, 50)
    );

    await readClient.close();

    // ── a write is recorded, with its arguments ────────────────────────────
    console.log('\na successful write');
    const writeClient = await connect(writeToken.token);
    const key = `audit-${Date.now()}`;

    await writeClient.callTool({
      name: 'add_transaction',
      arguments: {
        accountId: ids.account,
        amount: 120,
        type: 'expense',
        description: PROBE,
        idempotencyKey: key,
      },
    });
    await new Promise((r) => setTimeout(r, 300));

    const afterWrite = await rowsFor(writeToken.id);
    const writeRow = afterWrite.find((r) => r.tool === 'add_transaction');

    check('writes exactly one row', afterWrite.length === 1, `${afterWrite.length} rows`);
    check('the row is marked mutating', writeRow?.mutating === true);
    check('the outcome is success', writeRow?.outcome === 'success');
    check(
      'the duration was measured',
      (writeRow?.durationMs ?? -1) >= 0,
      String(writeRow?.durationMs)
    );

    const args = writeRow?.args as Record<string, unknown> | null;
    check('the arguments are stored', args?.amount === 120 && args?.type === 'expense');
    check('the description is stored', args?.description === PROBE);
    check('the idempotency key is kept, so a replay is traceable', args?.idempotencyKey === key);

    const result = writeRow?.result as { transaction?: { id?: string } } | null;
    check('the resulting transaction id is stored', typeof result?.transaction?.id === 'string');

    // ── a failing write is recorded with its error code ────────────────────
    console.log('\na write that fails validation');
    const failedCall = await writeClient.callTool({
      name: 'add_transaction',
      arguments: {
        accountId: ids.account,
        amount: 45.5,
        type: 'expense',
        description: PROBE,
        idempotencyKey: `audit-bad-${Date.now()}`,
      },
    });
    check(
      'the client sees an error result',
      failedCall.isError === true,
      textOf(failedCall).slice(0, 50)
    );
    await new Promise((r) => setTimeout(r, 300));

    const afterFail = await rowsFor(writeToken.id);
    const failRow = afterFail.find((r) => r.outcome === 'error');
    check('a row was written for the failure', failRow !== undefined);
    check(
      'the error code is stored',
      failRow?.errorCode === 'VALIDATION_ERROR',
      String(failRow?.errorCode)
    );
    check('the error message is stored', (failRow?.errorMessage ?? '').length > 0);
    check('it is marked mutating', failRow?.mutating === true);

    // ── a replayed write is still a success, and still one row ─────────────
    console.log('\na replayed write');
    const beforeReplay = (await rowsFor(writeToken.id)).length;
    await writeClient.callTool({
      name: 'add_transaction',
      arguments: {
        accountId: ids.account,
        amount: 120,
        type: 'expense',
        description: PROBE,
        idempotencyKey: key,
      },
    });
    await new Promise((r) => setTimeout(r, 300));

    const afterReplay = await rowsFor(writeToken.id);
    check('the replay adds its own audit row', afterReplay.length === beforeReplay + 1);
    check(
      'and it is recorded as a success, because it was',
      afterReplay.at(-1)?.outcome === 'success'
    );
    check(
      'the ledger still holds one transaction for that key',
      (await db.select().from(transactions).where(eq(transactions.userId, ids.user))).length === 1
    );

    await writeClient.close();

    // ── a read that fails is recorded ──────────────────────────────────────
    console.log('\na read that fails');
    const badReadClient = await connect(readToken.token);
    const badRead = await badReadClient.callTool({
      name: 'get_transaction',
      arguments: { id: '99999999-9999-4999-8999-999999999999' },
    });
    check(
      'the client sees an error result',
      badRead.isError === true,
      textOf(badRead).slice(0, 50)
    );
    await new Promise((r) => setTimeout(r, 300));

    const readRows = await rowsFor(readToken.id);
    check('the refused read leaves a row', readRows.length === 1, `${readRows.length} rows`);
    check('marked non-mutating', readRows[0]?.mutating === false);
    check(
      'with its error code',
      (readRows[0]?.errorCode ?? '').length > 0,
      String(readRows[0]?.errorCode)
    );

    await badReadClient.close();

    // ── nothing sensitive reached the table ────────────────────────────────
    console.log('\nno credential in the table');
    const everything = await db.select().from(mcpAuditLog).where(eq(mcpAuditLog.userId, ids.user));
    const blob = JSON.stringify(everything);
    check(
      'no token plaintext',
      !blob.includes(readToken.token) && !blob.includes(writeToken.token)
    );
    check('no bearer header', !/bearer\s+pfm_/i.test(blob));

    // ── the reader scopes to its own user ──────────────────────────────────
    console.log('\nthe audit reader');
    const { listAuditEntries, countAuditEntries } = await import('../src/lib/mcp/audit');

    const mine = await listAuditEntries({ userId: ids.user });
    check('lists this user’s rows newest first', mine.length >= 4, `${mine.length} rows`);

    /**
     * Compared pairwise, skipping the first row.
     *
     * The first version used `at(i - 1)`, which for `i === 0` returns the LAST
     * element rather than undefined: `at` counts from the end when the index is
     * negative, and `0 - 1` is -1. So it compared the newest row against the
     * oldest and reported a failure on correctly ordered data. Caught by running
     * it, which is the point of the check.
     */
    const ordered = mine.every((row, i) => {
      const previous = i === 0 ? undefined : mine[i - 1];
      return previous === undefined || previous.createdAt >= row.createdAt;
    });
    check('newest first', ordered);

    const writesOnly = await listAuditEntries({ userId: ids.user, mutatingOnly: true });
    check(
      'the mutating filter drops the failed read',
      writesOnly.every((r) => r.mutating)
    );

    const otherUser = await listAuditEntries({ userId: '99999999-9999-4999-8999-999999999999' });
    check('another user id sees nothing', otherUser.length === 0);

    check('the count matches', (await countAuditEntries(ids.user)) === everything.length);

    const page = await listAuditEntries({ userId: ids.user, limit: 2 });
    check('a limit is honoured', page.length === 2);
    const cursor = page.at(-1);
    if (!cursor) throw new Error('a limit of 2 returned no rows');

    const nextPage = await listAuditEntries({
      userId: ids.user,
      limit: 2,
      before: cursor.createdAt,
    });
    check(
      'the cursor pages without repeating a row',
      nextPage.every((r) => !page.some((p) => p.id === r.id))
    );
  } finally {
    server.stop();
    await cleanup();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
};

main().catch(async (error) => {
  console.error('verify failed:', error);
  await cleanup().catch(() => {});
  process.exit(1);
});
