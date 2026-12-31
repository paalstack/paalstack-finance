#!/usr/bin/env tsx
/**
 * Verifies the MCP token module against the real database.
 *
 *   pnpm tsx --env-file=.env.local scripts/verify-mcp-tokens.ts
 *
 * The unit tests prove the rules. They cannot prove the SQL, and the parts that
 * only the database can answer are exactly the ones that would fail quietly:
 *
 *   - does an insert actually round-trip the hash, the scopes and the expiry
 *   - does the unique index on `token_hash` reject a duplicate
 *   - does a revoke scoped by user id refuse somebody else's token
 *   - does a token minted for user A verify as user A and not B
 *
 * Every token this creates is revoked and deleted before it exits.
 */
import { eq, inArray } from 'drizzle-orm';

import { db } from '../src/lib/db';
import { mcpTokens } from '../src/lib/db/schema/mcp-tokens';
import { profiles } from '../src/lib/db/schema/profiles';
import {
  assertScope,
  hashToken,
  listTokens,
  mintToken,
  revokeToken,
  touchLastUsed,
  verifyToken,
} from '../src/lib/mcp/tokens';

let failures = 0;

const check = (label: string, passed: boolean, detail = ''): void => {
  if (!passed) failures += 1;
  console.log(`  ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  ${detail}` : ''}`);
};

/** Names created by this run, so cleanup is exact rather than a wildcard. */
const created: string[] = [];

const main = async (): Promise<void> => {
  const users = await db.select({ id: profiles.id, email: profiles.email }).from(profiles).limit(2);

  if (users.length < 2) {
    console.log(`need two profiles to test isolation; found ${users.length}`);
    process.exit(1);
  }

  const [alice, bob] = users as [(typeof users)[number], (typeof users)[number]];
  console.log(`users: ${alice.email} / ${bob.email}\n`);

  try {
    // ── mint and verify ─────────────────────────────────────────────────────
    console.log('mint and verify');
    const name = `verify-tokens-${Date.now()}`;
    created.push(name);

    const minted = await mintToken(alice.id, { name });
    check('returns a pfm_ token', minted.token.startsWith('pfm_'));
    check(
      'defaults to read only',
      JSON.stringify(minted.scopes) === '["read"]',
      minted.scopes.join(',')
    );
    check('prefix is 8 chars', minted.prefix.length === 8, minted.prefix);
    check('prefix matches the token', minted.token.startsWith(minted.prefix));

    const [stored] = await db.select().from(mcpTokens).where(eq(mcpTokens.id, minted.id)).limit(1);

    check('stores the hash, not the token', stored?.tokenHash === hashToken(minted.token));
    check('does not store the plaintext anywhere', !JSON.stringify(stored).includes(minted.token));
    check(
      'expiry is about 90 days out',
      Boolean(stored && stored.expiresAt.getTime() > Date.now() + 80 * 86_400_000)
    );

    const verified = await verifyToken(minted.token);
    check('verifies as the minting user', verified.ok && verified.principal.userId === alice.id);
    check(
      'reports the stored scopes',
      verified.ok && JSON.stringify(verified.principal.scopes) === '["read"]'
    );

    // ── scope enforcement ───────────────────────────────────────────────────
    console.log('\nscope enforcement');
    if (verified.ok) {
      let threw = false;
      try {
        assertScope(verified.principal, 'write');
      } catch {
        threw = true;
      }
      check('a read token cannot write', threw);

      let readOk = true;
      try {
        assertScope(verified.principal, 'read');
      } catch {
        readOk = false;
      }
      check('a read token can read', readOk);
    }

    const writable = await mintToken(alice.id, {
      name: `${name}-write`,
      scopes: ['read', 'write'],
    });
    created.push(`${name}-write`);
    const writeVerified = await verifyToken(writable.token);
    let writeOk = false;
    if (writeVerified.ok) {
      try {
        assertScope(writeVerified.principal, 'write');
        writeOk = true;
      } catch {
        writeOk = false;
      }
    }
    check('a read+write token can write', writeOk);

    // ── isolation ───────────────────────────────────────────────────────────
    console.log('\nisolation');
    const bobs = await mintToken(bob.id, { name: `${name}-bob` });
    created.push(`${name}-bob`);

    const bobsVerified = await verifyToken(bobs.token);
    check(
      "bob's token verifies as bob",
      bobsVerified.ok && bobsVerified.principal.userId === bob.id
    );
    check(
      "bob's token never reports alice",
      !(bobsVerified.ok && bobsVerified.principal.userId === alice.id)
    );

    // A revoke scoped to the wrong user must not touch the row.
    let refused = false;
    try {
      await revokeToken(bob.id, minted.id);
    } catch {
      refused = true;
    }
    check("bob cannot revoke alice's token", refused);
    const stillLive = await verifyToken(minted.token);
    check("alice's token still works after that attempt", stillLive.ok);

    // ── revocation ──────────────────────────────────────────────────────────
    console.log('\nrevocation');
    await revokeToken(alice.id, minted.id);
    const afterRevoke = await verifyToken(minted.token);
    check('a revoked token is refused', !afterRevoke.ok && afterRevoke.reason === 'revoked');

    // Revoking twice is not an error: the caller asked for it dead and it is.
    let twiceOk = true;
    try {
      await revokeToken(alice.id, minted.id);
    } catch {
      twiceOk = false;
    }
    check('revoking twice is idempotent', twiceOk);

    // ── expiry ──────────────────────────────────────────────────────────────
    console.log('\nexpiry');
    const shortLived = await mintToken(alice.id, { name: `${name}-short`, ttlDays: 1 });
    created.push(`${name}-short`);
    check('a 1-day token verifies now', (await verifyToken(shortLived.token)).ok);
    const later = new Date(Date.now() + 2 * 86_400_000);
    const expired = await verifyToken(shortLived.token, later);
    check('the same token is expired two days on', !expired.ok && expired.reason === 'expired');

    // ── listing ─────────────────────────────────────────────────────────────
    console.log('\nlisting');
    const listed = await listTokens(alice.id);
    const mine = listed.filter((t) => t.name.startsWith(name));
    check("lists the caller's tokens", mine.length === 3, `${mine.length}`);
    check(
      'marks the revoked one inactive',
      mine.find((t) => t.id === minted.id)?.isActive === false
    );
    check('marks the live one active', mine.find((t) => t.id === writable.id)?.isActive === true);
    check('never exposes a hash', !JSON.stringify(listed).includes('tokenHash'));
    check(
      'scopes come back typed',
      mine.every((t) => t.scopes.every((s) => s === 'read' || s === 'write'))
    );

    // ── last used ───────────────────────────────────────────────────────────
    console.log('\nlast used');
    await touchLastUsed(writable.id);
    const [touched] = await db
      .select({ lastUsedAt: mcpTokens.lastUsedAt })
      .from(mcpTokens)
      .where(eq(mcpTokens.id, writable.id))
      .limit(1);
    check('records a timestamp', touched?.lastUsedAt instanceof Date);

    await touchLastUsed(minted.id);
    const [notTouched] = await db
      .select({ lastUsedAt: mcpTokens.lastUsedAt })
      .from(mcpTokens)
      .where(eq(mcpTokens.id, minted.id))
      .limit(1);
    check('does not touch a revoked token', notTouched?.lastUsedAt === null);

    // ── validation ──────────────────────────────────────────────────────────
    console.log('\nvalidation');
    const rejects = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
      let threw = false;
      try {
        await fn();
      } catch {
        threw = true;
      }
      check(label, threw);
    };

    await rejects('refuses a blank name', () => mintToken(alice.id, { name: '   ' }));
    await rejects('refuses an unknown scope', () =>
      mintToken(alice.id, { name: `${name}-bad`, scopes: ['admin' as never] })
    );
    await rejects('refuses a zero-day expiry', () =>
      mintToken(alice.id, { name: `${name}-z`, ttlDays: 0 })
    );
    await rejects('refuses an over-long expiry', () =>
      mintToken(alice.id, { name: `${name}-y`, ttlDays: 100_000 })
    );

    // ── duplicate hash is refused by the index ──────────────────────────────
    console.log('\nduplicate hash');
    let duplicateRefused = false;
    const existingHash = stored?.tokenHash;
    check('the minted row has a hash to reuse', typeof existingHash === 'string');
    try {
      await db.insert(mcpTokens).values({
        userId: alice.id,
        name: `${name}-dup`,
        tokenPrefix: 'pfm_dup0',
        tokenHash: existingHash ?? 'missing',
        expiresAt: new Date(Date.now() + 86_400_000),
      });
    } catch {
      duplicateRefused = true;
    }
    check('the unique index rejects a reused hash', duplicateRefused);
  } finally {
    // ── cleanup ─────────────────────────────────────────────────────────────
    const removed = await db
      .delete(mcpTokens)
      .where(inArray(mcpTokens.name, [...created, `${created[0]}-dup`]))
      .returning({ id: mcpTokens.id });
    console.log(`\ncleanup: removed ${removed.length} row(s)`);

    // Every row this run could have made, including the duplicate-hash attempt.
    // The previous version compared a name against created[0] as well, which made
    // the check pass whenever that one name was gone even if others survived.
    const possibleNames = [...created, `${created[0]}-dup`];
    const leftovers = await db
      .select({ id: mcpTokens.id, name: mcpTokens.name })
      .from(mcpTokens)
      .where(inArray(mcpTokens.name, possibleNames));
    check(
      'no rows left behind',
      leftovers.length === 0,
      leftovers.length > 0 ? leftovers.map((r) => r.name).join(',') : ''
    );

    const [total] = await db.select({ id: mcpTokens.id }).from(mcpTokens).limit(1);
    console.log(
      `  note  mcp_tokens holds ${total ? "at least one row (other users' tokens)" : 'zero rows'}`
    );
  }

  console.log(`\n${failures === 0 ? 'all checks passed' : `${failures} CHECK(S) FAILED`}`);
  if (failures > 0) process.exit(1);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
