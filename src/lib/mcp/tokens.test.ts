// @vitest-environment node

import { describe, expect, it } from 'vitest';

import {
  assertScope,
  generateToken,
  hasScope,
  hashToken,
  isExpired,
  isRevoked,
  isWellFormedToken,
  normaliseScopes,
  tokenPrefix,
  verifyTokenWith,
  type McpPrincipal,
  type TokenLookupRow,
} from './tokens';

/**
 * These test the security rules, not the database.
 *
 * The rules are the part that can be wrong in a way nothing notices: a check that
 * accepts a revoked token still returns data, and a check that leaks *why* a token
 * failed is invisible until somebody probes it. The SQL underneath is covered by
 * the live verification script, where a mocked aggregate would prove nothing.
 */

const DAY = 24 * 60 * 60 * 1000;

const row = (overrides: Partial<TokenLookupRow> = {}): TokenLookupRow => ({
  id: 'token-1',
  userId: 'user-1',
  scopes: ['read'],
  expiresAt: new Date(Date.now() + 30 * DAY),
  revokedAt: null,
  ...overrides,
});

/** A lookup that returns `candidate` for any hash, recording what it was asked. */
const lookupReturning = (candidate: TokenLookupRow | null) => {
  const seen: string[] = [];
  const fn = async (hash: string): Promise<TokenLookupRow | null> => {
    seen.push(hash);
    return candidate;
  };
  return { fn, seen };
};

describe('generateToken', () => {
  it('produces a pfm_ token with 256 bits of entropy', () => {
    const token = generateToken();
    expect(token.startsWith('pfm_')).toBe(true);
    // 32 bytes base64url encodes to 43 characters with no padding.
    expect(token).toHaveLength(4 + 43);
    expect(token).toMatch(/^pfm_[A-Za-z0-9_-]{43}$/);
  });

  it('never repeats across 2000 calls', () => {
    // A collision here would mean two users sharing a credential. 2000 draws from
    // a 256-bit space is a weak test of randomness and a strong test of "not a
    // counter or a seeded value", which is the failure that actually happens.
    const seen = new Set(Array.from({ length: 2000 }, () => generateToken()));
    expect(seen.size).toBe(2000);
  });
});

describe('hashToken', () => {
  it('is stable and hex', () => {
    const token = generateToken();
    expect(hashToken(token)).toBe(hashToken(token));
    expect(hashToken(token)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('differs for a token one character different', () => {
    const token = generateToken();
    const mutated = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
    expect(hashToken(mutated)).not.toBe(hashToken(token));
  });

  it('is not the token itself', () => {
    const token = generateToken();
    expect(hashToken(token)).not.toContain(token);
  });
});

describe('tokenPrefix', () => {
  it('reveals pfm_ and four characters, and no more', () => {
    const token = generateToken();
    const prefix = tokenPrefix(token);
    expect(prefix).toBe(token.slice(0, 8));
    expect(prefix).toHaveLength(8);
    // The whole point: it cannot reconstruct the token.
    expect(prefix.length).toBeLessThan(token.length / 4);
  });
});

describe('isWellFormedToken', () => {
  it('accepts what generateToken produces', () => {
    expect(isWellFormedToken(generateToken())).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['no prefix', generateToken().slice(4)],
    ['wrong prefix', `xyz_${generateToken().slice(4)}`],
    ['truncated', generateToken().slice(0, -1)],
    ['too long', `${generateToken()}A`],
    ['padding', `${generateToken().slice(0, -1)}=`],
    ['whitespace inside', `pfm_${'a'.repeat(20)} ${'a'.repeat(22)}`],
    ['a JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhdHRhY2tlciJ9.sig'],
    ['plain words', 'Bearer token'],
  ])('rejects %s', (_label, value) => {
    expect(isWellFormedToken(value)).toBe(false);
  });
});

describe('isRevoked and isExpired', () => {
  it('treats a null revokedAt as live', () => {
    expect(isRevoked({ revokedAt: null })).toBe(false);
    expect(isRevoked({ revokedAt: new Date() })).toBe(true);
  });

  it('treats the expiry instant itself as spent', () => {
    // `<=`, not `<`. A token whose expiry is exactly now must not get one more tick.
    const now = new Date('2026-12-31T00:00:00.000Z');
    expect(isExpired({ expiresAt: now }, now)).toBe(true);
    expect(isExpired({ expiresAt: new Date(now.getTime() + 1) }, now)).toBe(false);
    expect(isExpired({ expiresAt: new Date(now.getTime() - 1) }, now)).toBe(true);
  });
});

describe('normaliseScopes', () => {
  it('keeps known scopes in canonical order', () => {
    expect(normaliseScopes(['write', 'read'])).toEqual(['read', 'write']);
  });

  it('drops unknown values rather than trusting them', () => {
    // A value here means something wrote the column outside the constraint. The
    // safe reading is fewer rights, never more.
    expect(normaliseScopes(['read', 'admin', 'superuser'])).toEqual(['read']);
    expect(normaliseScopes(['nonsense'])).toEqual([]);
  });
});

describe('hasScope and assertScope', () => {
  const principal = (scopes: McpPrincipal['scopes']): McpPrincipal => ({
    tokenId: 't',
    userId: 'u',
    scopes,
  });

  it('grants what the token carries and refuses what it does not', () => {
    expect(hasScope(['read'], 'read')).toBe(true);
    expect(hasScope(['read'], 'write')).toBe(false);
    expect(hasScope(['read', 'write'], 'write')).toBe(true);
    expect(hasScope([], 'read')).toBe(false);
  });

  it('a read-only token cannot write, and the message says what to do', () => {
    // This is the highest-value check in the module: one token granting read plus
    // write is the most valuable credential in the product.
    expect(() => assertScope(principal(['read']), 'write')).toThrow(/read-only/i);
    expect(() => assertScope(principal(['read']), 'write')).toThrow(/write/);
  });

  it('a write token passes', () => {
    expect(() => assertScope(principal(['read', 'write']), 'write')).not.toThrow();
  });

  it('a token with no scopes cannot even read', () => {
    expect(() => assertScope(principal([]), 'read')).toThrow();
  });
});

describe('verifyTokenWith', () => {
  const now = new Date('2026-12-31T00:00:00.000Z');

  it('accepts a live token and reports the principal', async () => {
    const token = generateToken();
    const { fn, seen } = lookupReturning(row({ scopes: ['read', 'write'] }));

    const result = await verifyTokenWith(token, fn, now);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.principal.userId).toBe('user-1');
    expect(result.principal.tokenId).toBe('token-1');
    expect(result.principal.scopes).toEqual(['read', 'write']);
    // The database was asked with the hash, never the token.
    expect(seen).toEqual([hashToken(token)]);
    expect(seen[0]).not.toBe(token);
  });

  it('rejects a malformed token without touching the database', async () => {
    const { fn, seen } = lookupReturning(row());

    const result = await verifyTokenWith('not-a-token', fn, now);

    expect(result).toEqual({ ok: false, reason: 'malformed' });
    // The important half: a garbage header costs no query, so it cannot be used
    // to measure timing or to load the database.
    expect(seen).toEqual([]);
  });

  it('rejects an unknown token', async () => {
    const { fn } = lookupReturning(null);
    const result = await verifyTokenWith(generateToken(), fn, now);
    expect(result).toEqual({ ok: false, reason: 'unknown' });
  });

  it('rejects a revoked token even when the hash matches', async () => {
    // The case a naive implementation gets wrong: it looks the row up, finds it,
    // and never checks `revoked_at`.
    const { fn } = lookupReturning(row({ revokedAt: new Date(now.getTime() - DAY) }));
    const result = await verifyTokenWith(generateToken(), fn, now);
    expect(result).toEqual({ ok: false, reason: 'revoked' });
  });

  it('rejects an expired token', async () => {
    const { fn } = lookupReturning(row({ expiresAt: new Date(now.getTime() - 1) }));
    const result = await verifyTokenWith(generateToken(), fn, now);
    expect(result).toEqual({ ok: false, reason: 'expired' });
  });

  it('reports revocation, not expiry, when both are true', async () => {
    // A revoked token that also expired should say revoked: that is the fact the
    // user acted on, and it is what the log needs to be useful.
    const { fn } = lookupReturning(
      row({ revokedAt: new Date(now.getTime() - DAY), expiresAt: new Date(now.getTime() - DAY) })
    );
    const result = await verifyTokenWith(generateToken(), fn, now);
    expect(result).toEqual({ ok: false, reason: 'revoked' });
  });

  it('drops an unknown stored scope instead of granting it', async () => {
    const { fn } = lookupReturning(row({ scopes: ['read', 'god'] }));
    const result = await verifyTokenWith(generateToken(), fn, now);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.principal.scopes).toEqual(['read']);
  });
});
