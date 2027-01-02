// @vitest-environment node

import { beforeAll, describe, expect, it } from 'vitest';

import { enforceRateLimit } from './rate-limit';

/**
 * The limiter's job is to stop a runaway client loop, not a person. The tests
 * that matter are therefore: a normal burst passes, a sustained flood is refused
 * with an actionable response, and one user's flood does not touch another user.
 *
 * That last one is why the key is the user id. Keying by IP would make every
 * household behind one NAT share a budget, so one person's broken client would
 * lock out their family.
 *
 * These hit a real Postgres, since the store is now a table. See
 * `lib/utils/rate-limit.test.ts` for the setup note, and for why the keys are
 * namespaced instead of the table being cleared between cases: Vitest runs test
 * files in parallel, so a global reset in one file wipes the other's counters
 * mid-test and the failure points at the limiter rather than the suite.
 */
const url = process.env.RATE_LIMIT_TEST_DATABASE_URL;

const ns = `t-${process.pid}-${Date.now().toString(36)}`;
const user = (name: string) => `${ns}:${name}`;

const flood = async (userId: string, name: 'read' | 'write', times: number) => {
  let refused: Response | null = null;
  for (let i = 0; i < times; i += 1) {
    refused = await enforceRateLimit(userId, name);
  }
  return refused;
};

describe.skipIf(!url)('enforceRateLimit', () => {
  beforeAll(async () => {
    const { default: postgres } = await import('postgres');
    const sql = postgres(url as string, { prepare: false });
    await sql.unsafe(`
      CREATE TABLE IF NOT EXISTS rate_limits (
        key text PRIMARY KEY NOT NULL,
        window_start timestamp with time zone NOT NULL,
        count integer DEFAULT 0 NOT NULL,
        updated_at timestamp with time zone NOT NULL DEFAULT now()
      );
    `);
    await sql.end();
  });

  it('allows a normal burst of writes', async () => {
    // Ten transactions in a minute is an active voice session, not abuse.
    for (let i = 0; i < 10; i += 1) {
      expect(await enforceRateLimit(user('burst'), 'write')).toBeNull();
    }
  });

  it('refuses a write flood with 429', async () => {
    const refused = await flood(user('flood'), 'write', 61);
    expect(refused).not.toBeNull();
    expect(refused?.status).toBe(429);
  });

  it('sends a Retry-After header in seconds', async () => {
    const refused = await flood(user('retry'), 'write', 61);
    const retryAfter = refused?.headers.get('retry-after');
    expect(retryAfter).toBeTruthy();
    // Seconds, not milliseconds: a client that reads "60000" waits 16 hours.
    expect(Number(retryAfter)).toBeGreaterThan(0);
    expect(Number(retryAfter)).toBeLessThanOrEqual(60);
  });

  it('answers with the standard error envelope', async () => {
    const refused = await flood(user('envelope'), 'write', 61);
    const body = (await refused?.json()) as {
      success: boolean;
      error: { code: string; message: string };
    };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('RATE_LIMITED');
  });

  it('does not let a flood by one user refuse another user', async () => {
    await flood(user('flooder'), 'write', 61);
    expect(await enforceRateLimit(user('innocent'), 'write')).toBeNull();
  });

  it('keeps reads and writes in separate budgets', async () => {
    await flood(user('mixed'), 'write', 61);
    expect(await enforceRateLimit(user('mixed'), 'read')).toBeNull();
  });
});
