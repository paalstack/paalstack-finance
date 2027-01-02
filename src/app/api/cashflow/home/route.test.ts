// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The home endpoint.
 *
 * Two properties matter more than the payload's shape:
 *
 *   1. **An unauthenticated caller is refused before any query runs.** The summary
 *      reads every account, every loan and every obligation the caller can see. A
 *      handler that built the summary first and checked auth second would leak it.
 *   2. **A failure is an error envelope, not zeros.** The one thing this endpoint
 *      must never do is answer 200 with a zero balance because the database was
 *      down, because the client would render that as "you have no money".
 */

const buildSummaryMock = vi.fn();

vi.mock('@/lib/cashflow/home', () => ({
  buildHomeSummary: (...args: unknown[]) => buildSummaryMock(...args),
}));

const authenticateMock = vi.fn();
vi.mock('@/lib/api/auth', () => ({
  authenticateRequest: (...args: unknown[]) => authenticateMock(...args),
  withUser: async (_auth: unknown, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('@/lib/api/rate-limit', () => ({
  enforceRateLimit: () => null,
}));

const { GET, POST } = await import('./route');

const USER_ID = '11111111-1111-4111-8111-111111111111';

const request = () => new Request('https://example.test/api/cashflow/home');

const authed = () =>
  authenticateMock.mockResolvedValue({
    auth: { user: { id: USER_ID, email: 'a@example.test' }, accessToken: 'token' },
    response: null,
  });

const summary = {
  today: '2027-01-02',
  currency: 'INR',
  safeToSpend: '142800',
  safeToSpendDisplay: '1428.00',
  safeToSpendSentence: '₹1,428 a day for the next 9 days, until salary.',
  daysUntilSalary: 9,
  nextSalaryDate: '2027-01-11',
  nextDebit: null,
  projectedLow: '4125000',
  projectedLowDisplay: '41250.00',
  projectedLowDate: '2027-01-08',
  projectedLowConfidence: 'certain',
  shortfallDate: null,
  fundingNeeded: '0',
  fundingNeededDisplay: '0.00',
  totalBalance: '5000000',
  totalBalanceDisplay: '50000.00',
  committedUntilSalary: '875000',
  committedUntilSalaryDisplay: '8750.00',
  safetyBuffer: '0',
  safetyBufferDisplay: '0.00',
  action: {
    id: 'clear',
    urgency: 'none',
    title: 'Nothing needs you today',
    detail: 'The next debit is Rent on 2027-01-05, and the balance covers it.',
    href: '/calendar',
    cta: 'See the month',
    costIfIgnored: null,
    costIfIgnoredDisplay: null,
  },
  atRiskCount: 0,
  coveredCount: 1,
  isEmpty: false,
  forecast: {
    from: '2027-01-02',
    to: '2027-01-11',
    points: [{ date: '2027-01-02', balance: '5000000', obligations: 0 }],
  },
};

describe('GET /api/cashflow/home', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuses a request with no session and never builds a summary', async () => {
    authenticateMock.mockResolvedValue({
      auth: null,
      response: new Response(JSON.stringify({ success: false }), { status: 401 }),
    });

    const response = await GET(request());

    expect(response.status).toBe(401);
    expect(buildSummaryMock).not.toHaveBeenCalled();
  });

  it('returns the summary for the caller, scoped to their own id', async () => {
    authed();
    buildSummaryMock.mockResolvedValue(summary);

    const response = await GET(request());
    const body = (await response.json()) as { success: boolean; data: typeof summary };

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.safeToSpend).toBe('142800');
    expect(buildSummaryMock).toHaveBeenCalledWith(USER_ID);
  });

  it('serialises money as strings so a client cannot lose exactness', async () => {
    authed();
    buildSummaryMock.mockResolvedValue(summary);

    const body = (await (await GET(request())).json()) as { data: typeof summary };

    expect(typeof body.data.safeToSpend).toBe('string');
    expect(typeof body.data.projectedLow).toBe('string');
    expect(typeof body.data.committedUntilSalary).toBe('string');
  });

  it('answers with an error envelope rather than zeros when the build fails', async () => {
    authed();
    buildSummaryMock.mockRejectedValue(new Error('connection terminated unexpectedly'));

    const response = await GET(request());
    const body = (await response.json()) as { success: boolean; data?: unknown };

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(body.success).toBe(false);
    expect(body.data).toBeUndefined();
  });
});

describe('POST /api/cashflow/home', () => {
  it('answers 501 and names the gap instead of pretending to support a preview', async () => {
    /** `POST` returns a response synchronously; there is nothing to await. */
    const response = POST();
    const body = (await response.json()) as { error: { message: string } };

    expect(response.status).toBe(501);
    expect(body.error.message).toContain('Scenario previews are not built yet');
  });
});
