// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The calendar endpoint's two responsibilities: refuse an unauthenticated caller,
 * and refuse a malformed month before a date parser sees it.
 *
 * The month check is worth its own test because the failure mode is a 500 from
 * `date-fns` with a message about an Invalid Date, which tells a client nothing and
 * looks like a server bug rather than a bad request.
 */

const loadMonthMock = vi.fn();

vi.mock('@/lib/cashflow/calendar-query', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/cashflow/calendar-query');
  return {
    ...actual,
    loadCalendarMonth: (...args: unknown[]) => loadMonthMock(...args),
  };
});

const authenticateMock = vi.fn();
vi.mock('@/lib/api/auth', () => ({
  authenticateRequest: (...args: unknown[]) => authenticateMock(...args),
  withUser: async (_auth: unknown, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('@/lib/api/rate-limit', () => ({
  enforceRateLimit: () => null,
}));

const { GET } = await import('./route');

const USER_ID = '11111111-1111-4111-8111-111111111111';

const request = (query = '') => new Request(`https://example.test/api/cashflow/calendar${query}`);

const authed = () =>
  authenticateMock.mockResolvedValue({
    auth: { user: { id: USER_ID, email: 'a@example.test' }, accessToken: 'token' },
    response: null,
  });

const month = {
  month: '2027-01',
  from: '2027-01-01',
  to: '2027-01-31',
  entries: [],
  totalsByKind: { emi: 0, credit_card: 0, rent: 0, bill: 0, sip: 0, insurance: 0, other: 0 },
  total: 0,
  remainingTotal: 0,
  truncated: false,
};

describe('GET /api/cashflow/calendar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuses an unauthenticated caller before reading anything', async () => {
    authenticateMock.mockResolvedValue({
      auth: null,
      response: new Response(JSON.stringify({ success: false }), { status: 401 }),
    });

    const response = await GET(request());

    expect(response.status).toBe(401);
    expect(loadMonthMock).not.toHaveBeenCalled();
  });

  it('returns this month when no month is asked for', async () => {
    authed();
    loadMonthMock.mockResolvedValue(month);

    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(loadMonthMock).toHaveBeenCalledWith(USER_ID, { month: undefined });
  });

  it('passes a valid month through', async () => {
    authed();
    loadMonthMock.mockResolvedValue(month);

    await GET(request('?month=2027-03'));

    expect(loadMonthMock).toHaveBeenCalledWith(USER_ID, { month: '2027-03' });
  });

  it('rejects a malformed month with 422 instead of a parser crash', async () => {
    authed();

    for (const bad of ['2027-13', '2027-00', 'january', '2027-1', '2027-01-01']) {
      const response = await GET(request(`?month=${bad}`));
      expect(response.status).toBe(422);
    }

    expect(loadMonthMock).not.toHaveBeenCalled();
  });

  it('names the expected format in the rejection', async () => {
    authed();

    const response = await GET(request('?month=2027-13'));
    const body = (await response.json()) as { error: { message: string } };

    expect(body.error.message).toContain('YYYY-MM');
  });

  it('returns an error envelope when the read fails', async () => {
    authed();
    loadMonthMock.mockRejectedValue(new Error('connection terminated unexpectedly'));

    const response = await GET(request());
    const body = (await response.json()) as { success: boolean };

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(body.success).toBe(false);
  });
});
