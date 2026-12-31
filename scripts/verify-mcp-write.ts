#!/usr/bin/env tsx
/**
 * End-to-end verification of `add_transaction` against the real database.
 *
 *   pnpm tsx --env-file=.env.local scripts/verify-mcp-write.ts
 *
 * Needs a build (`pnpm build`). Spawns `next start`, mints a read-only token and a
 * write token, and drives the endpoint with a real MCP client, because the thing
 * under test is the whole chain: token -> 401 gate -> handler -> per-request
 * server -> tool -> scope check -> action -> balance.
 *
 * The two assertions that cannot be made any other way:
 *
 *   - a read-only token does not even see `add_transaction` in `tools/list`, and
 *     a forced call is refused
 *   - the same idempotency key twice produces one row, and the second call says
 *     it replayed
 *
 * Every transaction and token this creates is deleted before it exits.
 */
import { spawn } from 'node:child_process';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { eq, inArray } from 'drizzle-orm';

import { db } from '../src/lib/db';
import { accounts } from '../src/lib/db/schema/accounts';
import { mcpTokens } from '../src/lib/db/schema/mcp-tokens';
import { profiles } from '../src/lib/db/schema/profiles';
import { transactions } from '../src/lib/db/schema/transactions';
import { mintToken } from '../src/lib/mcp/tokens';
import { todayInIndia } from '../src/lib/mcp/write-tools';

const PORT = 3142;
const BASE = `http://127.0.0.1:${PORT}`;

let failures = 0;
const check = (label: string, passed: boolean, detail = ''): void => {
  if (!passed) failures += 1;
  console.log(`  ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  ${detail}` : ''}`);
};

/** Marks every row this script writes, so cleanup can find them by value. */
const PROBE_DESCRIPTION = 'verify-mcp-write probe';

const createdTokenNames: string[] = [];
const createdTransactionIds: string[] = [];

const textOf = (result: { content?: unknown }): string => {
  const blocks = result.content as { type: string; text?: string }[] | undefined;
  const text = blocks?.[0]?.text;
  if (typeof text !== 'string') throw new Error('tool returned no text content');
  return text;
};

/**
 * Parses a tool's structured result.
 *
 * Reads `structuredContent` first, because that is the field a client is meant to
 * use, and falls back to the text block. Returning the raw text when it is not
 * JSON makes a bad result visible as its own message instead of a parse stack.
 */
const payloadOf = <T>(result: { content?: unknown; structuredContent?: unknown }): T => {
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent as T;
  }
  return JSON.parse(textOf(result)) as T;
};

const startServer = async (): Promise<{ stop: () => void }> => {
  const child = spawn('pnpm', ['start', '-p', String(PORT)], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NODE_ENV: 'production' },
  });
  child.stdout.resume();
  child.stderr.resume();

  for (let i = 0; i < 120; i += 1) {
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
  const client = new Client({ name: 'verify-mcp-write', version: '0.0.1' }, { capabilities: {} });
  await client.connect(transport);
  return client;
};

const balanceOf = async (accountId: string): Promise<number> => {
  const [row] = await db
    .select({ balance: accounts.balance })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .limit(1);
  return Number(row?.balance ?? NaN);
};

const main = async (): Promise<void> => {
  const [user] = await db
    .select({ id: profiles.id, email: profiles.email })
    .from(profiles)
    .limit(1);

  if (!user) {
    console.log('no profiles to test with');
    process.exit(1);
  }

  const [account] = await db
    .select({ id: accounts.id, name: accounts.name, balance: accounts.balance })
    .from(accounts)
    .where(eq(accounts.userId, user.id))
    .limit(1);

  if (!account) {
    console.log('the seeded user has no account; nothing to write against');
    process.exit(1);
  }

  console.log(`user: ${user.email}`);
  console.log(`account: ${account.name} (balance ${account.balance})\n`);

  const server = await startServer();

  const readToken = await mintToken(user.id, { name: `verify-write-read-${Date.now()}` });
  createdTokenNames.push(readToken.name);
  const writeToken = await mintToken(user.id, {
    name: `verify-write-rw-${Date.now()}`,
    scopes: ['read', 'write'],
  });
  createdTokenNames.push(writeToken.name);

  try {
    // ── a read-only token cannot write ──────────────────────────────────────
    console.log('a read-only token');
    const readClient = await connect(readToken.token);

    const readList = await readClient.listTools();
    const readNames = readList.tools.map((t) => t.name);
    check(
      'does not see add_transaction in tools/list',
      !readNames.includes('add_transaction'),
      `${readNames.length} tools`
    );
    check('still sees the six reads', readNames.length === 6);

    /**
     * A forced call does not return an `isError` result: it never reaches a tool.
     * The SDK answers `Tool add_transaction not found` (-32602) because nothing
     * was registered under that name for this token. That is a stronger guarantee
     * than a refused execution, and it is why the gate is on registration as well
     * as inside the tool.
     */
    let forcedMessage = '';
    try {
      const forced = await readClient.callTool({
        name: 'add_transaction',
        arguments: {
          accountId: account.id,
          amount: 10,
          type: 'expense',
          idempotencyKey: `forced-${Date.now()}`,
        },
      });
      forcedMessage = textOf(forced);
    } catch (error) {
      forcedMessage = error instanceof Error ? error.message : String(error);
    }
    check(
      'a forced write call does not succeed',
      /not found|read-only/i.test(forcedMessage),
      forcedMessage.slice(0, 60)
    );

    await readClient.close();

    // ── a write token can ──────────────────────────────────────────────────
    console.log('\na write token');
    const writeClient = await connect(writeToken.token);

    const writeList = await writeClient.listTools();
    const writeNames = writeList.tools.map((t) => t.name);
    check(
      'sees add_transaction',
      writeNames.includes('add_transaction'),
      `${writeNames.length} tools`
    );
    const addTool = writeList.tools.find((t) => t.name === 'add_transaction');
    check('declares it not read-only', addTool?.annotations?.readOnlyHint === false);
    check('declares it not destructive', addTool?.annotations?.destructiveHint === false);

    const before = await balanceOf(account.id);
    const key = `verify-write-${Date.now()}`;

    // ── the write itself ───────────────────────────────────────────────────
    console.log('\nthe write');
    const created = payloadOf<{
      transaction: {
        id: string;
        amount: number;
        date: string;
        accountName: string;
        currency: string;
      };
      confirmation: string;
      replayed: boolean;
      warnings: string[];
    }>(
      await writeClient.callTool({
        name: 'add_transaction',
        arguments: {
          accountId: account.id,
          amount: 120,
          type: 'expense',
          description: PROBE_DESCRIPTION,
          idempotencyKey: key,
        },
      })
    );

    createdTransactionIds.push(created.transaction.id);

    check('returns a transaction id', typeof created.transaction.id === 'string');
    check('the amount is a number', created.transaction.amount === 120);
    check('it is not reported as a replay', created.replayed === false);
    check('the confirmation names the account', created.confirmation.includes(account.name));
    check('the confirmation names the amount', created.confirmation.includes('120'));
    check('the confirmation is a Spent line', /^Spent/.test(created.confirmation));
    check('the date is today in India', created.transaction.date === todayInIndia());

    const [stored] = await db
      .select()
      .from(transactions)
      .where(eq(transactions.id, created.transaction.id))
      .limit(1);
    check('the row is really in the database', stored !== undefined);
    check('with the right amount', stored?.amount === '120.00', stored?.amount);
    check('with status completed', stored?.status === 'completed');
    check('owned by the token user', stored?.userId === user.id);

    const after = await balanceOf(account.id);
    check(
      'the balance moved by exactly the amount',
      Math.abs(after - (before - 120)) < 0.01,
      `${before} -> ${after}`
    );

    // ── the replay ─────────────────────────────────────────────────────────
    console.log('\nthe same key again');
    const replay = payloadOf<{
      transaction: { id: string };
      confirmation: string;
      replayed: boolean;
    }>(
      await writeClient.callTool({
        name: 'add_transaction',
        arguments: {
          accountId: account.id,
          amount: 120,
          type: 'expense',
          description: PROBE_DESCRIPTION,
          idempotencyKey: key,
        },
      })
    );

    check('reports itself as a replay', replay.replayed === true);
    check('returns the same row', replay.transaction.id === created.transaction.id);
    check('the confirmation says already recorded', /already recorded/i.test(replay.confirmation));

    const afterReplay = await balanceOf(account.id);
    check(
      'the balance did not move again',
      Math.abs(afterReplay - after) < 0.01,
      `${after} -> ${afterReplay}`
    );

    const rows = await db
      .select({ id: transactions.id })
      .from(transactions)
      .where(eq(transactions.id, created.transaction.id));
    check('there is still exactly one row', rows.length === 1, `${rows.length}`);

    // ── the input rules, over the wire ─────────────────────────────────────
    console.log('\ninput rules');
    const missingKey = await writeClient.callTool({
      name: 'add_transaction',
      arguments: { accountId: account.id, amount: 50, type: 'expense' },
    });
    check('a call with no idempotencyKey is refused', missingKey.isError === true);
    check('and the message names the field', /idempotencyKey/i.test(textOf(missingKey)));

    const fractional = await writeClient.callTool({
      name: 'add_transaction',
      arguments: {
        accountId: account.id,
        amount: 45.5,
        type: 'expense',
        idempotencyKey: `frac-${Date.now()}`,
      },
    });
    check('a fractional amount is refused', fractional.isError === true);
    check('and offers the whole-rupee reading', /4550/.test(textOf(fractional)));

    const future = await writeClient.callTool({
      name: 'add_transaction',
      arguments: {
        accountId: account.id,
        amount: 50,
        type: 'expense',
        date: '2099-01-01',
        idempotencyKey: `future-${Date.now()}`,
      },
    });
    check('a future date is refused', future.isError === true);

    const foreign = await writeClient.callTool({
      name: 'add_transaction',
      arguments: {
        accountId: '99999999-9999-4999-8999-999999999999',
        amount: 50,
        type: 'expense',
        idempotencyKey: `foreign-${Date.now()}`,
      },
    });
    check('an account it cannot see is refused', foreign.isError === true);

    const afterRules = await balanceOf(account.id);
    check('no refused call moved the balance', Math.abs(afterRules - afterReplay) < 0.01);

    await writeClient.close();

    // ── income ─────────────────────────────────────────────────────────────
    console.log('\nincome');
    const incomeClient = await connect(writeToken.token);
    const income = payloadOf<{
      transaction: { id: string };
      confirmation: string;
      warnings: string[];
    }>(
      await incomeClient.callTool({
        name: 'add_transaction',
        arguments: {
          accountId: account.id,
          amount: 5000,
          type: 'income',
          description: `${PROBE_DESCRIPTION} income`,
          idempotencyKey: `income-${Date.now()}`,
        },
      })
    );

    createdTransactionIds.push(income.transaction.id);
    check('the confirmation says Received', /^Received/.test(income.confirmation));
    check('it warns, because income is the side that goes unnoticed', income.warnings.length > 0);

    const afterIncome = await balanceOf(account.id);
    check(
      'income raises the balance',
      Math.abs(afterIncome - (afterReplay + 5000)) < 0.01,
      `${afterReplay} -> ${afterIncome}`
    );

    await incomeClient.close();
  } finally {
    server.stop();
    await new Promise((r) => setTimeout(r, 800));

    /**
     * Rows are also found by their description, not only by the ids collected
     * above. A run that throws mid-write never records the id, and the first
     * version of this script left a real ₹120 row and a moved balance behind
     * exactly that way. Cleanup has to work when the assertions do not.
     */
    const byDescription = await db
      .select({ id: transactions.id })
      .from(transactions)
      .where(eq(transactions.description, PROBE_DESCRIPTION));
    for (const row of byDescription) {
      if (!createdTransactionIds.includes(row.id)) createdTransactionIds.push(row.id);
    }

    if (createdTransactionIds.length > 0) {
      // The balance effects are reversed by deleting through the same rows, so
      // the seeded account is left exactly as it was found.
      const [restored] = await db
        .select({ id: accounts.id })
        .from(accounts)
        .where(eq(accounts.id, account.id))
        .limit(1);
      if (restored) {
        await db
          .update(accounts)
          .set({ balance: account.balance })
          .where(eq(accounts.id, account.id));
      }
      const removed = await db
        .delete(transactions)
        .where(inArray(transactions.id, createdTransactionIds))
        .returning({ id: transactions.id });
      console.log(
        `\ncleanup: removed ${removed.length} transaction(s), balance restored to ${account.balance}`
      );
    }

    const removedTokens = await db
      .delete(mcpTokens)
      .where(inArray(mcpTokens.name, createdTokenNames))
      .returning({ id: mcpTokens.id });
    console.log(`cleanup: removed ${removedTokens.length} token(s)`);

    const leftoverTx = await db
      .select({ id: transactions.id })
      .from(transactions)
      .where(
        inArray(
          transactions.id,
          createdTransactionIds.length > 0
            ? createdTransactionIds
            : ['00000000-0000-4000-8000-000000000000']
        )
      );
    check('no transactions left behind', leftoverTx.length === 0, `${leftoverTx.length}`);

    const leftoverTokens = await db
      .select({ id: mcpTokens.id })
      .from(mcpTokens)
      .where(inArray(mcpTokens.name, createdTokenNames.length > 0 ? createdTokenNames : ['none']));
    check('no tokens left behind', leftoverTokens.length === 0);

    const finalBalance = await balanceOf(account.id);
    check(
      'the account balance is back where it started',
      Math.abs(finalBalance - Number(account.balance)) < 0.01,
      `${finalBalance}`
    );
  }

  console.log(`\n${failures === 0 ? 'all checks passed' : `${failures} CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
