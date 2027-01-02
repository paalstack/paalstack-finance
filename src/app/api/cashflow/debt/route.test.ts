// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The debt endpoint's routing.
 *
 * The two shapes it returns - a plan and a single loan's schedule - are selected by a
 * query parameter, so the test that matters is that a `loanId` for somebody else's
 * loan is a 404 and not an empty table.
 */

const loadPlanMock = vi.fn();
const loadAmortisationMock = vi.fn();

vi.mock('@/lib/cashflow/debt-query', () => ({
  loadDebtPlan: (...args: unknown[]) => loadPlanMock(...args),
  loadAmortisation: (...args: unknown[]) => loadAmortisationMock(...args),
}));

const authenticateMock = vi.fn();
vi.mock('@/lib/api/auth', () => ({
  authenticateRequest: (...args: unknown[]) => authenticateMock(...args),
}));

vi.mock('@/lib/api/rate-limit', () => ({
  enforceRateLimit: () => null,
}));

const { GET } = await import('./route');

const USER_ID = '11111111-1111-4111-8111-111111111111';

const authed = () =>
  authenticateMock.mockResolvedValue({
    auth: { user: { id: USER_ID, email: 'a@example.test' }, accessToken: 'token' },
    response: null,
  });

const request = (query = '') => new Request(`https://example.test/api/cashflow/debt${query}`);

const plan = {
  currency: 'INR',
  order: [],
  monthlyOutflow: 0,
  monthlyOutflowDisplay: '0.00',
  baselineInterest: 0,
  baselineInterestDisplay: '0.00',
  baselineMonths: 0,
  totalOutstanding: 0,
  totalOutstandingDisplay: '0.00',
  strategy: 'avalanche',
  prepaymentExample: null,
};

describe('GET /api/cashflow/debt', () => {
  beforeEach(() => vi.clearAllMocks());

  it('refuses an unauthenticated caller', async () => {
    authenticateMock.mockResolvedValue({
      auth: null,
      response: new Response(JSON.stringify({ success: false }), { status: 401 }),
    });

    const response = await GET(request());

    expect(response.status).toBe(401);
    expect(loadPlanMock).not.toHaveBeenCalled();
  });

  it('returns the plan under avalanche by default', async () => {
    authed();
    loadPlanMock.mockResolvedValue(plan);

    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(loadPlanMock).toHaveBeenCalledWith(USER_ID, { strategy: 'avalanche' });
  });

  it('passes the snowball strategy through', async () => {
    authed();
    loadPlanMock.mockResolvedValue({ ...plan, strategy: 'snowball' });

    await GET(request('?strategy=snowball'));

    expect(loadPlanMock).toHaveBeenCalledWith(USER_ID, { strategy: 'snowball' });
  });

  it('rejects an unknown strategy with 422 instead of silently using avalanche', async () => {
    authed();

    const response = await GET(request('?strategy=fastest'));
    const body = (await response.json()) as { error: { message: string } };

    expect(response.status).toBe(422);
    expect(body.error.message).toContain('avalanche or snowball');
    expect(loadPlanMock).not.toHaveBeenCalled();
  });

  it('returns one loan schedule when a loanId is given', async () => {
    authed();
    loadAmortisationMock.mockResolvedValue({ loanId: 'loan-1', rows: [] });

    const response = await GET(request('?loanId=loan-1'));

    expect(response.status).toBe(200);
    expect(loadAmortisationMock).toHaveBeenCalledWith(USER_ID, 'loan-1');
    expect(loadPlanMock).not.toHaveBeenCalled();
  });

  it('answers 404 for a loan the caller cannot see, not an empty table', async () => {
    authed();
    loadAmortisationMock.mockResolvedValue(null);

    const response = await GET(request('?loanId=someone-elses-loan'));

    expect(response.status).toBe(404);
  });

  it('returns an error envelope when the read fails', async () => {
    authed();
    loadPlanMock.mockRejectedValue(new Error('connection terminated unexpectedly'));

    const response = await GET(request());
    const body = (await response.json()) as { success: boolean };

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(body.success).toBe(false);
  });
});
