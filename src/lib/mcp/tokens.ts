import { createHash, randomBytes } from 'node:crypto';

import { and, desc, eq, isNull } from 'drizzle-orm';

import { db } from '@/lib/db';
import { mcpTokens } from '@/lib/db/schema/mcp-tokens';
import { type McpTokenScope, MCP_TOKEN_SCOPES } from '@/lib/db/schema/mcp-tokens';
import { ForbiddenError, NotFoundError, ValidationError } from '@/lib/utils/error';

/**
 * Minting and verification for MCP access tokens.
 *
 * A connector is configured once and then used for months, and a Supabase access
 * token expires in an hour, so an external client needs a credential it can hold.
 * These are that credential. `mcp_tokens` stores a SHA-256 of each token and never
 * the token itself.
 *
 * Two properties this module is built to guarantee, both of which have a test:
 *
 *   1. **A rejection never says why.** Invalid, revoked and expired all collapse
 *      to the same refusal at the edge. Internally the reason is available so it
 *      can be logged, but distinguishing them to a caller tells an attacker which
 *      half of the credential they got right.
 *   2. **Scopes are checked, not assumed.** A token minted to answer questions
 *      carries `read` only, and `assertScope` is what stops it writing to the
 *      ledger. The database also constrains the column, so a typo cannot produce
 *      a token that silently passes every check.
 *
 * SHA-256 rather than bcrypt: the token is 256 bits of CSPRNG output, so there is
 * no dictionary to slow down, and a per-request bcrypt would add roughly 100ms to
 * every tool call to defend against an attack that cannot happen.
 */

/** Every token starts with this, so a leaked one is greppable in logs and diffs. */
export const TOKEN_PREFIX = 'pfm_';

/** Bytes of entropy. 32 bytes is 256 bits, which base64url encodes to 43 chars. */
const TOKEN_BYTES = 32;

/** How long a freshly minted token lasts. Rotation is a re-mint. */
export const DEFAULT_TTL_DAYS = 90;

/** Bounds on a caller-supplied TTL, so no token is eternal and none is useless. */
export const MIN_TTL_DAYS = 1;
export const MAX_TTL_DAYS = 365;

/** A token as it exists after minting: the plaintext, and only this once. */
export type MintedToken = {
  /** The credential. Returned exactly once, never stored, never retrievable. */
  token: string;
  id: string;
  name: string;
  prefix: string;
  scopes: McpTokenScope[];
  expiresAt: Date;
};

/** The row shape verification needs. Deliberately narrower than the table. */
export type TokenLookupRow = {
  id: string;
  userId: string;
  scopes: string[];
  expiresAt: Date;
  revokedAt: Date | null;
};

/** A verified caller. This is what a tool binds to. */
export type McpPrincipal = {
  tokenId: string;
  userId: string;
  scopes: McpTokenScope[];
};

/**
 * Why a token was refused.
 *
 * `malformed` never reaches the database: a value that cannot be one of our
 * tokens is rejected before a query, so a garbage header costs nothing.
 */
export type TokenRejection = 'malformed' | 'unknown' | 'revoked' | 'expired';

export type VerifyResult =
  { ok: true; principal: McpPrincipal } | { ok: false; reason: TokenRejection };

// ── Pure helpers ─────────────────────────────────────────────────────────────
// These carry the security rules and are unit-tested without a database.

/**
 * A fresh token: `pfm_` plus 43 base64url characters.
 *
 * base64url rather than base64 so the value survives a URL, a JSON string and a
 * shell paste without escaping. `randomBytes` is the CSPRNG, not `Math.random`.
 */
export const generateToken = (): string =>
  `${TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString('base64url')}`;

/** SHA-256 hex of a token. What the database stores and what lookups use. */
export const hashToken = (token: string): string =>
  createHash('sha256').update(token, 'utf8').digest('hex');

/**
 * The display prefix: `pfm_` plus four characters.
 *
 * Enough for a user to tell two tokens apart in a list, far too little to be
 * useful to anyone who reads it. Stored in a column of its own so the settings
 * screen never needs the plaintext.
 */
export const tokenPrefix = (token: string): string => token.slice(0, TOKEN_PREFIX.length + 4);

/**
 * Whether a string could be one of our tokens at all.
 *
 * Checked before any database work: a header of `Bearer hello` should not cost a
 * round trip, and treating it as "unknown" would let an attacker measure the
 * difference between a malformed token and a wrong one.
 *
 * The length check is exact because we generate the value ourselves: 4 characters
 * of prefix plus 43 of base64url for 32 bytes. A token that is any other length
 * was not minted here.
 */
export const isWellFormedToken = (value: string): boolean => {
  if (!value.startsWith(TOKEN_PREFIX)) return false;
  const body = value.slice(TOKEN_PREFIX.length);
  // 32 bytes -> ceil(32 * 4 / 3) = 43 base64url characters, no padding.
  if (body.length !== 43) return false;
  return /^[A-Za-z0-9_-]+$/.test(body);
};

/** True when the row has been revoked. */
export const isRevoked = (row: Pick<TokenLookupRow, 'revokedAt'>): boolean =>
  row.revokedAt !== null;

/**
 * True when the row has expired.
 *
 * Strictly `<=` at the boundary: a token whose expiry is exactly now is spent.
 * The alternative lets a token live one extra tick, which is the wrong direction
 * for a credential.
 */
export const isExpired = (row: Pick<TokenLookupRow, 'expiresAt'>, now: Date): boolean =>
  row.expiresAt.getTime() <= now.getTime();

/**
 * Narrows a stored `text[]` to the scope union.
 *
 * The database constrains this column, so an unknown value here means the data was
 * written by something that bypassed the constraint. Dropping the unknown entries
 * rather than trusting them means the worst case is a token with fewer rights than
 * intended, never more.
 */
export const normaliseScopes = (scopes: readonly string[]): McpTokenScope[] =>
  MCP_TOKEN_SCOPES.filter((scope) => scopes.includes(scope));

/** True when the principal may perform an action requiring `scope`. */
export const hasScope = (scopes: readonly string[], scope: McpTokenScope): boolean =>
  scopes.includes(scope);

/**
 * Verifies a presented token against a lookup.
 *
 * The lookup is injected so the rejection rules can be tested without a database,
 * which matters because the rules are the security surface, not the query. Order
 * is deliberate: malformed, then unknown, then revoked, then expired.
 */
export const verifyTokenWith = async (
  rawToken: string,
  lookup: (hash: string) => Promise<TokenLookupRow | null>,
  now: Date
): Promise<VerifyResult> => {
  if (!isWellFormedToken(rawToken)) return { ok: false, reason: 'malformed' };

  const row = await lookup(hashToken(rawToken));
  if (!row) return { ok: false, reason: 'unknown' };

  // Revoked before expired: a revoked token that has also expired should report
  // the revocation, because that is the fact the user acted on.
  if (isRevoked(row)) return { ok: false, reason: 'revoked' };
  if (isExpired(row, now)) return { ok: false, reason: 'expired' };

  return {
    ok: true,
    principal: {
      tokenId: row.id,
      userId: row.userId,
      scopes: normaliseScopes(row.scopes),
    },
  };
};

/** Throws `ForbiddenError` unless the principal carries `scope`. */
export const assertScope = (principal: McpPrincipal, scope: McpTokenScope): void => {
  if (!hasScope(principal.scopes, scope)) {
    throw new ForbiddenError(
      `This token is read-only. Mint one with the "write" scope to record transactions.`
    );
  }
};

// ── Database-backed operations ───────────────────────────────────────────────

const lookupByHash = async (hash: string): Promise<TokenLookupRow | null> => {
  const [row] = await db
    .select({
      id: mcpTokens.id,
      userId: mcpTokens.userId,
      scopes: mcpTokens.scopes,
      expiresAt: mcpTokens.expiresAt,
      revokedAt: mcpTokens.revokedAt,
    })
    .from(mcpTokens)
    .where(eq(mcpTokens.tokenHash, hash))
    .limit(1);

  return row ?? null;
};

/** Verifies a presented token against the database. */
export const verifyToken = async (rawToken: string, now = new Date()): Promise<VerifyResult> =>
  verifyTokenWith(rawToken, lookupByHash, now);

/**
 * Mints a token for a user.
 *
 * The plaintext exists in this function's return value and nowhere else: it is
 * never logged, never stored, and cannot be recovered afterwards. If the caller
 * loses it, the fix is to mint another, which is why revoking is cheap.
 *
 * `read` is the default scope on purpose. The common case is a connector that
 * answers questions, and it should not hold ledger-write power it never asked for.
 */
export const mintToken = async (
  userId: string,
  input: { name: string; scopes?: McpTokenScope[]; ttlDays?: number }
): Promise<MintedToken> => {
  const name = input.name.trim();
  if (name.length === 0) throw new ValidationError('Give the token a name so you can identify it');

  const scopes = input.scopes && input.scopes.length > 0 ? input.scopes : (['read'] as const);
  const unknown = scopes.filter((scope) => !MCP_TOKEN_SCOPES.includes(scope));
  if (unknown.length > 0) {
    throw new ValidationError(`Unknown scope: ${unknown.join(', ')}. Use read or write.`);
  }

  const ttlDays = input.ttlDays ?? DEFAULT_TTL_DAYS;
  if (!Number.isInteger(ttlDays) || ttlDays < MIN_TTL_DAYS || ttlDays > MAX_TTL_DAYS) {
    throw new ValidationError(
      `Expiry must be a whole number of days between ${MIN_TTL_DAYS} and ${MAX_TTL_DAYS}`
    );
  }

  const token = generateToken();
  const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);

  const [row] = await db
    .insert(mcpTokens)
    .values({
      userId,
      name,
      scopes: [...scopes],
      tokenPrefix: tokenPrefix(token),
      tokenHash: hashToken(token),
      expiresAt,
    })
    .returning({
      id: mcpTokens.id,
      name: mcpTokens.name,
      tokenPrefix: mcpTokens.tokenPrefix,
      scopes: mcpTokens.scopes,
      expiresAt: mcpTokens.expiresAt,
    });

  if (!row) throw new ValidationError('Failed to create the token');

  return {
    token,
    id: row.id,
    name: row.name,
    prefix: row.tokenPrefix,
    scopes: normaliseScopes(row.scopes),
    expiresAt: row.expiresAt,
  };
};

/** What the settings list shows. Never includes the hash or the plaintext. */
export type TokenSummary = {
  id: string;
  name: string;
  prefix: string;
  scopes: McpTokenScope[];
  lastUsedAt: Date | null;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
  /** True when this token would be refused right now. */
  isActive: boolean;
};

/** Every token the caller owns, newest first, including revoked ones. */
export const listTokens = async (userId: string, now = new Date()): Promise<TokenSummary[]> => {
  const rows = await db
    .select()
    .from(mcpTokens)
    .where(eq(mcpTokens.userId, userId))
    .orderBy(desc(mcpTokens.createdAt));

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    prefix: row.tokenPrefix,
    scopes: normaliseScopes(row.scopes),
    lastUsedAt: row.lastUsedAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    createdAt: row.createdAt,
    isActive: row.revokedAt === null && !isExpired(row, now),
  }));
};

/**
 * Revokes a token, soft.
 *
 * Scoped by `userId` in the same query, so a caller cannot revoke somebody else's
 * token by guessing an id: the update simply matches nothing and the caller gets
 * `NotFoundError`, the same answer as an id that does not exist.
 *
 * Revoking an already-revoked token is not an error. The caller asked for it to be
 * dead and it is dead; a 409 would make a retried request fail on its own success.
 */
export const revokeToken = async (userId: string, tokenId: string): Promise<{ id: string }> => {
  const [row] = await db
    .update(mcpTokens)
    .set({ revokedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(mcpTokens.id, tokenId), eq(mcpTokens.userId, userId)))
    .returning({ id: mcpTokens.id });

  if (!row) throw new NotFoundError('Token');
  return { id: row.id };
};

/**
 * Records that a token was used.
 *
 * Best-effort and never awaited by the caller: a failed timestamp write must not
 * fail a tool call that already did its work. Its purpose is to make a stale token
 * visible in the settings list, not to be an audit trail, and it is explicitly not
 * one: it records when, not what.
 */
export const touchLastUsed = async (tokenId: string): Promise<void> => {
  try {
    await db
      .update(mcpTokens)
      .set({ lastUsedAt: new Date() })
      .where(and(eq(mcpTokens.id, tokenId), isNull(mcpTokens.revokedAt)));
  } catch {
    // A missing timestamp is cosmetic. Swallowing it is deliberate.
  }
};
