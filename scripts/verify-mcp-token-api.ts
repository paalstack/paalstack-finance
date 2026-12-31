#!/usr/bin/env tsx
/**
 * Verifies the token management routes and the token lifecycle over the wire.
 *
 *   pnpm tsx --env-file=.env.local scripts/verify-mcp-token-api.ts
 *
 * Needs a build (`pnpm build`). Spawns `next start` and drives the real HTTP
 * surface, because the two things this has to prove cannot be proved in-process:
 *
 *   1. **The management routes refuse an unauthenticated caller.** Minting is the
 *      escalation path. A `pfm_` token that could mint another token would make
 *      revocation meaningless, because the holder would already have a
 *      replacement. These routes accept a Supabase session only, and that is
 *      asserted here against the running app rather than against a mock.
 *   2. **A revoked token is refused on its next request, over HTTP.** The unit
 *      tests check the rejection rules against a lookup; this checks that the
 *      route actually consults them.
 *
 * The authenticated branch of the management routes is covered by
 * `src/app/api/mcp-tokens/route.test.ts`, not here: it needs a live Supabase
 * session, and none exists on this machine. Stated plainly rather than implied,
 * because "verified" should mean verified.
 *
 * Every token this creates is deleted before it exits.
 */
import { spawn } from 'node:child_process';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { eq, inArray } from 'drizzle-orm';

import { db } from '../src/lib/db';
import { mcpTokens } from '../src/lib/db/schema/mcp-tokens';
import { profiles } from '../src/lib/db/schema/profiles';
import { listTokens, mintToken, revokeToken, verifyToken } from '../src/lib/mcp/tokens';

const PORT = 3143;
const BASE = `http://127.0.0.1:${PORT}`;

let failures = 0;
const check = (label: string, passed: boolean, detail = ''): void => {
  if (!passed) failures += 1;
  console.log(`  ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  ${detail}` : ''}`);
};

const createdNames: string[] = [];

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
  const client = new Client({ name: 'verify-token-api', version: '0.0.1' }, { capabilities: {} });
  await client.connect(transport);
  return client;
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

  console.log(`user: ${user.email}\n`);

  const server = await startServer();

  try {
    // ── the management routes refuse an unauthenticated caller ──────────────
    console.log('the management routes');

    const listAnon = await fetch(`${BASE}/api/mcp-tokens`);
    check(
      'GET /api/mcp-tokens is 401 without a session',
      listAnon.status === 401,
      `${listAnon.status}`
    );

    const mintAnon = await fetch(`${BASE}/api/mcp-tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'should-not-exist' }),
    });
    check(
      'POST /api/mcp-tokens is 401 without a session',
      mintAnon.status === 401,
      `${mintAnon.status}`
    );

    const mintedAnonBody = (await mintAnon.json()) as { success: boolean };
    check('and returns the error envelope, not a token', mintedAnonBody.success === false);
    check('no token leaked in the body', !JSON.stringify(mintedAnonBody).includes('pfm_'));

    const revokeAnon = await fetch(`${BASE}/api/mcp-tokens/22222222-2222-4222-8222-222222222222`, {
      method: 'DELETE',
    });
    check(
      'DELETE /api/mcp-tokens/[id] is 401 without a session',
      revokeAnon.status === 401,
      `${revokeAnon.status}`
    );

    const [phantom] = await db
      .select({ id: mcpTokens.id })
      .from(mcpTokens)
      .where(eq(mcpTokens.name, 'should-not-exist'));
    check('the refused mint created no row', phantom === undefined);

    // ── a token minted through the same module the CLI uses ─────────────────
    console.log('\nthe token lifecycle');
    const name = `verify-token-api-${Date.now()}`;
    createdNames.push(name);

    const minted = await mintToken(user.id, { name });
    check('a minted token starts with pfm_', minted.token.startsWith('pfm_'));
    check('it defaults to read only', JSON.stringify(minted.scopes) === '["read"]');

    const verified = await verifyToken(minted.token);
    check('it verifies', verified.ok === true);

    const client = await connect(minted.token);
    const tools = await client.listTools();
    check('it can list tools over HTTP', tools.tools.length === 6, `${tools.tools.length}`);
    check('and cannot see the write tool', !tools.tools.some((t) => t.name === 'add_transaction'));

    const accounts = await client.callTool({ name: 'get_accounts', arguments: {} });
    check('it can read data over HTTP', accounts.isError !== true);

    const listed = await listTokens(user.id);
    const summary = listed.find((t) => t.id === minted.id);
    check('it appears in the list', summary !== undefined);
    check('as active', summary?.isActive === true);
    check('and never exposes a hash', !JSON.stringify(listed).includes('tokenHash'));

    await client.close();

    // ── revocation is immediate over HTTP ──────────────────────────────────
    console.log('\nrevocation');
    await revokeToken(user.id, minted.id);

    const afterRevoke = await fetch(`${BASE}/api/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${minted.token}`,
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    check(
      'a revoked token is 401 on the next request',
      afterRevoke.status === 401,
      `${afterRevoke.status}`
    );

    const verifyAfter = await verifyToken(minted.token);
    check('and verification says revoked', !verifyAfter.ok && verifyAfter.reason === 'revoked');

    const relisted = await listTokens(user.id);
    check(
      'the list marks it inactive',
      relisted.find((t) => t.id === minted.id)?.isActive === false
    );

    // Revoking twice is not an error: the caller asked for it dead and it is.
    let twiceOk = true;
    try {
      await revokeToken(user.id, minted.id);
    } catch {
      twiceOk = false;
    }
    check('revoking twice is idempotent', twiceOk);

    // ── the write scope is not reachable from a read token ─────────────────
    console.log('\nno escalation from a token');
    const writeAttempt = await fetch(`${BASE}/api/mcp-tokens`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${minted.token}`,
      },
      body: JSON.stringify({ name: 'escalation-attempt', scopes: ['read', 'write'] }),
    });
    /**
     * A `pfm_` token in the Authorization header is not a Supabase session, so
     * `authenticateRequest` verifies it against the auth server, fails, and
     * answers 401. It never reaches the handler.
     */
    check(
      'a token cannot mint another token',
      writeAttempt.status === 401,
      `${writeAttempt.status}`
    );

    const [escalated] = await db
      .select({ id: mcpTokens.id })
      .from(mcpTokens)
      .where(eq(mcpTokens.name, 'escalation-attempt'));
    check('and no escalated row exists', escalated === undefined);
  } finally {
    server.stop();
    await new Promise((r) => setTimeout(r, 800));

    const removed = await db
      .delete(mcpTokens)
      .where(inArray(mcpTokens.name, createdNames))
      .returning({ id: mcpTokens.id });
    console.log(`\ncleanup: removed ${removed.length} token(s)`);

    const leftover = await db
      .select({ id: mcpTokens.id, name: mcpTokens.name })
      .from(mcpTokens)
      .where(inArray(mcpTokens.name, createdNames));
    check('no tokens left behind', leftover.length === 0);

    const [total] = await db.select({ id: mcpTokens.id }).from(mcpTokens).limit(1);
    console.log(`  note  mcp_tokens holds ${total ? 'other rows' : 'zero rows'}`);
  }

  console.log(`\n${failures === 0 ? 'all checks passed' : `${failures} CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
