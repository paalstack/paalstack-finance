#!/usr/bin/env tsx
/**
 * Mints, lists and revokes MCP tokens from a terminal.
 *
 *   pnpm tsx --env-file=.env.local scripts/mcp-token.ts mint --email you@example.com --name "Claude Desktop"
 *   pnpm tsx --env-file=.env.local scripts/mcp-token.ts mint --email you@example.com --name "Cursor" --write
 *   pnpm tsx --env-file=.env.local scripts/mcp-token.ts list --email you@example.com
 *   pnpm tsx --env-file=.env.local scripts/mcp-token.ts revoke --email you@example.com --id <token-id>
 *
 * Why a CLI and not only the API: the API needs a signed-in session, and the
 * person who needs the first token has not connected a client yet. This runs on
 * the privileged Drizzle connection and goes through the same `tokens.ts` module
 * as the routes, so the rules are not duplicated.
 *
 * `--write` is a flag rather than a default, because the common case is a
 * connector that answers questions and it should not hold ledger-write power it
 * never asked for.
 *
 * The plaintext is printed to stdout once. It is not logged, not stored, and
 * cannot be recovered: losing it means minting another.
 */
import { eq } from 'drizzle-orm';

import { db } from '../src/lib/db';
import { profiles } from '../src/lib/db/schema/profiles';
import {
  DEFAULT_TTL_DAYS,
  MAX_TTL_DAYS,
  MIN_TTL_DAYS,
  listTokens,
  mintToken,
  revokeToken,
} from '../src/lib/mcp/tokens';

const USAGE = `
Usage:
  mcp-token mint   --email <email> --name <label> [--write] [--ttl <days>]
  mcp-token list   --email <email>
  mcp-token revoke --email <email> --id <token-id>

Options:
  --write      Also grant the "write" scope, so the token can record transactions.
  --ttl        Days until expiry, ${MIN_TTL_DAYS}-${MAX_TTL_DAYS}. Default ${DEFAULT_TTL_DAYS}.
`.trim();

type Args = {
  command: string;
  email?: string;
  name?: string;
  id?: string;
  write: boolean;
  ttl?: number;
};

const parseArgs = (argv: string[]): Args => {
  const [command = '', ...rest] = argv;
  const args: Args = { command, write: false };

  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    const value = rest[i + 1];

    switch (flag) {
      case '--email':
        args.email = value;
        i += 1;
        break;
      case '--name':
        args.name = value;
        i += 1;
        break;
      case '--id':
        args.id = value;
        i += 1;
        break;
      case '--ttl':
        args.ttl = Number(value);
        i += 1;
        break;
      case '--write':
        args.write = true;
        break;
      default:
        throw new Error(`Unknown argument: ${flag}\n\n${USAGE}`);
    }
  }

  return args;
};

const requireEmail = (args: Args): string => {
  if (!args.email) throw new Error(`--email is required\n\n${USAGE}`);
  return args.email;
};

/** Resolves the email to a profile id, refusing when there is no such user. */
const userIdFor = async (email: string): Promise<string> => {
  const [profile] = await db
    .select({ id: profiles.id, email: profiles.email })
    .from(profiles)
    .where(eq(profiles.email, email))
    .limit(1);

  if (!profile) {
    throw new Error(
      `No profile with email ${email}. Sign in once on the web app so the row exists, then retry.`
    );
  }

  return profile.id;
};

const formatDate = (date: Date): string =>
  new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeZone: 'Asia/Kolkata',
  }).format(date);

/**
 * The state a token is in, as one word.
 *
 * Revoked wins over expired: a token that was both revoked and has since expired
 * should read as revoked, because that is the fact the user acted on.
 */
const stateOf = (token: { revokedAt: Date | null; isActive: boolean }): string => {
  if (token.revokedAt) return 'revoked';
  return token.isActive ? 'active' : 'expired';
};

const main = async (): Promise<void> => {
  const args = parseArgs(process.argv.slice(2));

  if (!args.command || args.command === 'help' || args.command === '--help') {
    console.log(USAGE);
    return;
  }

  if (args.command === 'mint') {
    const email = requireEmail(args);
    if (!args.name) throw new Error(`--name is required\n\n${USAGE}`);

    const userId = await userIdFor(email);
    const scopes: ('read' | 'write')[] = args.write ? ['read', 'write'] : ['read'];

    const minted = await mintToken(userId, {
      name: args.name,
      scopes,
      ttlDays: args.ttl,
    });

    console.log('');
    console.log(`  token id    ${minted.id}`);
    console.log(`  name        ${minted.name}`);
    console.log(`  scopes      ${minted.scopes.join(', ')}`);
    console.log(`  expires     ${formatDate(minted.expiresAt)}`);
    console.log('');
    console.log('  Send this as "Authorization: Bearer <token>" to POST /api/mcp:');
    console.log('');
    console.log(`    ${minted.token}`);
    console.log('');
    console.log('  This is the only time it is shown. It is stored as a SHA-256 hash.');
    if (!args.write) {
      console.log('  Read-only: it cannot record transactions. Re-mint with --write if needed.');
    }
    console.log('');
    return;
  }

  if (args.command === 'list') {
    const email = requireEmail(args);
    const userId = await userIdFor(email);
    const tokens = await listTokens(userId);

    if (tokens.length === 0) {
      console.log(`No tokens for ${email}.`);
      return;
    }

    console.log('');
    for (const token of tokens) {
      const state = stateOf(token);
      console.log(`  ${token.prefix}…  ${token.name}`);
      console.log(`    id       ${token.id}`);
      console.log(`    scopes   ${token.scopes.join(', ')}`);
      console.log(`    state    ${state}`);
      console.log(`    expires  ${formatDate(token.expiresAt)}`);
      console.log(`    last use ${token.lastUsedAt ? formatDate(token.lastUsedAt) : 'never'}`);
      console.log('');
    }
    return;
  }

  if (args.command === 'revoke') {
    const email = requireEmail(args);
    if (!args.id) throw new Error(`--id is required\n\n${USAGE}`);

    const userId = await userIdFor(email);
    const revoked = await revokeToken(userId, args.id);
    console.log(`Revoked ${revoked.id}. It is refused on its next request.`);
    return;
  }

  throw new Error(`Unknown command: ${args.command}\n\n${USAGE}`);
};

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
