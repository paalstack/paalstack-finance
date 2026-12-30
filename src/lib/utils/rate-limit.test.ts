import { describe, expect, it, beforeEach, vi } from 'vitest';

import { AUTH_RATE_LIMITS, checkRateLimit, formatRetryAfter } from './rate-limit';

/**
 * The limiter is the only thing standing between the unauthenticated auth
 * actions and credential stuffing, but it also runs on every signup. Getting
 * the boundary wrong either lets an attacker through or locks a real user out
 * of their own signup, so pin both sides.
 */
describe('checkRateLimit', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('allows the first attempt and counts down the remaining budget', () => {
    const first = checkRateLimit('test:first', 3, 60_000);
    expect(first.allowed).toBe(true);
    expect(first.remaining).toBe(2);

    const second = checkRateLimit('test:first', 3, 60_000);
    expect(second.allowed).toBe(true);
    expect(second.remaining).toBe(1);
  });

  it('blocks once the limit is reached and reports the wait', () => {
    for (let i = 0; i < 3; i += 1) checkRateLimit('test:block', 3, 60_000);

    const blocked = checkRateLimit('test:block', 3, 60_000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterMs).toBeGreaterThan(0);
  });

  it('keeps separate buckets per key so one user cannot lock out another', () => {
    for (let i = 0; i < 3; i += 1) checkRateLimit('login:1.1.1.1', 3, 60_000);

    expect(checkRateLimit('login:1.1.1.1', 3, 60_000).allowed).toBe(false);
    expect(checkRateLimit('login:2.2.2.2', 3, 60_000).allowed).toBe(true);
  });

  it('frees the budget again after the window elapses', () => {
    for (let i = 0; i < 3; i += 1) checkRateLimit('test:window', 3, 60_000);
    expect(checkRateLimit('test:window', 3, 60_000).allowed).toBe(false);

    vi.advanceTimersByTime(60_001);

    expect(checkRateLimit('test:window', 3, 60_000).allowed).toBe(true);
  });
});

describe('AUTH_RATE_LIMITS', () => {
  it('gives a genuine user room to retry a typo', () => {
    // Five signup attempts an hour is one person fumbling a password plus
    // slack; anything tighter locks real users out of their own signup.
    expect(AUTH_RATE_LIMITS.signup.limit).toBeGreaterThanOrEqual(5);
    expect(AUTH_RATE_LIMITS.login.limit).toBeGreaterThanOrEqual(8);
  });

  it('still caps every action', () => {
    for (const preset of Object.values(AUTH_RATE_LIMITS)) {
      expect(preset.limit).toBeGreaterThan(0);
      expect(preset.windowMs).toBeGreaterThan(0);
    }
  });
});

describe('formatRetryAfter', () => {
  it('reports seconds under a minute and minutes above it', () => {
    expect(formatRetryAfter(1_500)).toBe('2s');
    expect(formatRetryAfter(90_000)).toBe('2m');
  });
});
