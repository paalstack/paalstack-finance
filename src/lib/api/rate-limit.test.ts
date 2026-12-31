// @vitest-environment node

import { beforeEach, describe, expect, it } from 'vitest';

import { resetRateLimits } from '@/lib/utils/rate-limit';

import { enforceRateLimit } from './rate-limit';

/**
 * The limiter's job is to stop a runaway client loop, not a person. The tests
 * that matter are therefore: a normal burst passes, a sustained flood is refused
 * with an actionable response, and one user's flood does not touch another user.
 *
 * That last one is why the key is the user id. Keying by IP would make every
 * household behind one NAT share a budget, so one person's broken client would
 * lock out their family.
 */

const flood = (userId: string, name: 'read' | 'write', times: number) => {
  let refused: Response | null = null;
  for (let i = 0; i < times; i += 1) {
    refused = enforceRateLimit(userId, name);
  }
  return refused;
};

describe('enforceRateLimit', () => {
  beforeEach(() => {
    resetRateLimits();
  });

  it('allows a normal burst of writes', () => {
    // Ten transactions in a minute is an active voice session, not abuse.
    for (let i = 0; i < 10; i += 1) {
      expect(enforceRateLimit('user-a', 'write')).toBeNull();
    }
  });

  it('refuses a write flood with 429', () => {
    const refused = flood('user-b', 'write', 61);
    expect(refused).not.toBeNull();
    expect(refused?.status).toBe(429);
  });

  it('sends a Retry-After header in seconds', async () => {
    const refused = flood('user-c', 'write', 61);
    const retryAfter = refused?.headers.get('retry-after');
    expect(retryAfter).toBeTruthy();
    // Seconds, not milliseconds: a client that reads "60000" waits 16 hours.
    expect(Number(retryAfter)).toBeGreaterThan(0);
    expect(Number(retryAfter)).toBeLessThanOrEqual(60);
  });

  it('answers with the standard error envelope', async () => {
    const refused = flood('user-d', 'write', 61);
    const body = (await refused?.json()) as {
      success: boolean;
      error: { code: string; message: string };
    };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('RATE_LIMITED');
    // The message must say what to do, not just that something failed.
    expect(body.error.message).toContain('Try again');
  });

  it('does not spend one user’s budget on another', () => {
    flood('noisy-user', 'write', 61);
    // A different user must still be allowed through.
    expect(enforceRateLimit('quiet-user', 'write')).toBeNull();
  });

  it('keeps read and write budgets separate', () => {
    // A client that burns its write budget while retrying a failing POST must
    // still be able to load the list it is showing.
    flood('user-e', 'write', 61);
    expect(enforceRateLimit('user-e', 'read')).toBeNull();
  });

  it('allows far more reads than writes', () => {
    // 100 reads is a plausible dashboard refresh loop; 100 writes is not.
    for (let i = 0; i < 100; i += 1) {
      expect(enforceRateLimit('user-f', 'read')).toBeNull();
    }
  });
});
