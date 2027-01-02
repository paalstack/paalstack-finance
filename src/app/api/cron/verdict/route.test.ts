// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The verdict cron.
 *
 * The authorisation is the whole test surface here, because this endpoint spends
 * money per user. A GET that runs unprotected is a stranger's ability to generate
 * hundreds of model calls on somebody else's bill.
 */

const generateMock = vi.fn();

vi.mock('@/lib/cashflow/verdict-generator', () => ({
  generateWeeklyVerdicts: (...args: unknown[]) => generateMock(...args),
}));

vi.mock('@/lib/env', () => ({
  env: { CRON_SECRET: 'a-sufficiently-long-test-secret' },
}));

const { GET } = await import('./route');

const request = (auth?: string) =>
  new Request('https://example.test/api/cron/verdict', {
    headers: auth ? { authorization: auth } : {},
  });

describe('GET /api/cron/verdict', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuses a call with no secret and generates nothing', async () => {
    const response = await GET(request());

    expect(response.status).toBe(401);
    expect(generateMock).not.toHaveBeenCalled();
  });

  it('refuses a wrong secret without saying how close it was', async () => {
    const response = await GET(request('Bearer almost-the-right-secret'));
    const body = (await response.json()) as { error: { message: string } };

    expect(response.status).toBe(401);
    expect(body.error.message).toBe('Unauthorized');
    expect(generateMock).not.toHaveBeenCalled();
  });

  it('accepts the configured secret and reports what it did', async () => {
    generateMock.mockResolvedValue({
      considered: 3,
      generated: 2,
      skipped: 1,
      failures: [],
    });

    const response = await GET(request('Bearer a-sufficiently-long-test-secret'));
    const body = (await response.json()) as { success: boolean; data: { generated: number } };

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.generated).toBe(2);
  });

  it('accepts a lowercase bearer scheme', async () => {
    generateMock.mockResolvedValue({ considered: 0, generated: 0, skipped: 0, failures: [] });

    const response = await GET(request('bearer a-sufficiently-long-test-secret'));
    expect(response.status).toBe(200);
  });

  it('is a 200 when there was nothing to do', async () => {
    generateMock.mockResolvedValue({ considered: 0, generated: 0, skipped: 0, failures: [] });

    const response = await GET(request('Bearer a-sufficiently-long-test-secret'));
    expect(response.status).toBe(200);
  });

  it('surfaces per-user failures in the payload rather than hiding them', async () => {
    generateMock.mockResolvedValue({
      considered: 2,
      generated: 1,
      skipped: 0,
      failures: [{ userId: 'u-2', error: 'bad loan row' }],
    });

    const body = (await (await GET(request('Bearer a-sufficiently-long-test-secret'))).json()) as {
      data: { failures: { userId: string }[] };
    };

    expect(body.data.failures).toHaveLength(1);
  });

  it('answers with an error envelope when the run throws', async () => {
    generateMock.mockRejectedValue(new Error('connection terminated unexpectedly'));

    const response = await GET(request('Bearer a-sufficiently-long-test-secret'));
    const body = (await response.json()) as { success: boolean };

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(body.success).toBe(false);
  });
});
