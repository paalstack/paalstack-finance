import { describe, expect, it } from 'vitest';

import { hashRequest, normaliseIdempotencyKey, IDEMPOTENCY_TTL_HOURS } from './idempotency';

describe('hashRequest', () => {
  it('produces the same hash regardless of key order', () => {
    const a = hashRequest({ amount: 500, accountId: 'x', type: 'expense' });
    const b = hashRequest({ type: 'expense', accountId: 'x', amount: 500 });
    expect(a).toBe(b);
  });

  it('changes when a value changes', () => {
    const a = hashRequest({ amount: 500 });
    const b = hashRequest({ amount: 501 });
    expect(a).not.toBe(b);
  });

  it('ignores undefined fields so a partial retry matches the original', () => {
    const a = hashRequest({ amount: 500, notes: undefined });
    const b = hashRequest({ amount: 500 });
    expect(a).toBe(b);
  });

  it('distinguishes a nested object from a flat one with the same keys', () => {
    const a = hashRequest({ meta: { a: 1 } });
    const b = hashRequest({ meta: 'a:1' });
    expect(a).not.toBe(b);
  });

  it('handles arrays positionally', () => {
    expect(hashRequest({ tags: ['a', 'b'] })).not.toBe(hashRequest({ tags: ['b', 'a'] }));
  });
});

describe('normaliseIdempotencyKey', () => {
  it('trims surrounding whitespace', () => {
    expect(normaliseIdempotencyKey('  abc-123  ')).toBe('abc-123');
  });

  it('rejects an empty key', () => {
    expect(() => normaliseIdempotencyKey('   ')).toThrow();
  });

  it('rejects a key longer than the gateway limit', () => {
    expect(() => normaliseIdempotencyKey('a'.repeat(256))).toThrow();
  });

  it('accepts a uuid', () => {
    const key = '3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
    expect(normaliseIdempotencyKey(key)).toBe(key);
  });
});

describe('IDEMPOTENCY_TTL_HOURS', () => {
  it('is a positive number of hours', () => {
    expect(IDEMPOTENCY_TTL_HOURS).toBeGreaterThan(0);
  });
});
