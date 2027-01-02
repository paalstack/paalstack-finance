// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The prepay simulator route.
 *
 * The arithmetic lives in `debt.ts` and is tested to the paisa, so what is asserted
 * here is the boundary: major units in, paise out, a stranger's loan refused, and the
 * comparison number passed through without being turned into advice.
 */

const loadLoanMock = vi.fn();

vi.mock('@/lib/cashflow/debt-query', () => ({
  loadLoanForSimulation: (...args: unknown[]) => loadLoanMock(...args),
}));

const authenticateMock = vi.fn();
vi.mock('@/lib/api/auth', () => ({
  authenticateRequest: (...args: unknown[]) => authenticateMock(...args),
}));

vi.mock('@/lib/api/rate-limit', () => ({
  enforceRateLimit: () => null,
}));

const { POST } = await import('./route');

const USER_ID = '11111111-1111-4111-8111-111111111111';
const LOAN_ID = '22222222-2222-4222-8222-222222222222';

const authed = () =>
  authenticateMock.mockResolvedValue({
    auth: { user: { id: USER_ID, email: 'a@example.test' }, accessToken: 'token' },
    response: null,
  });

const request = (body: unknown) =>
  new Request('https://example.test/api/cashflow/debt/prepay', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

/**
 * A 5,00,000 rupee loan at 12% with a 11,122 rupee EMI, all in paise.
 *
 * The zero counts are the point: 5,00,000 rupees is 50,000,000 paise, and a fixture
 * that wrote 5,000,000 would be a 50,000 rupee loan that any prepayment closes.
 */
const loan = {
  id: LOAN_ID,
  name: 'HDFC car loan',
  principal: 50_000_000,
  outstanding: 50_000_000,
  annualRate: 12,
  emi: 1_112_200,
  currency: 'INR',
};

describe('POST /api/cashflow/debt/prepay', () => {
  beforeEach(() => vi.clearAllMocks());

  it('refuses an unauthenticated caller', async () => {
    authenticateMock.mockResolvedValue({
      auth: null,
      response: new Response(JSON.stringify({ success: false }), { status: 401 }),
    });

    const response = await POST(request({ loanId: LOAN_ID, amount: 50000 }));

    expect(response.status).toBe(401);
    expect(loadLoanMock).not.toHaveBeenCalled();
  });

  it('converts major units to paise exactly once', async () => {
    authed();
    loadLoanMock.mockResolvedValue(loan);

    const body = (await (await POST(request({ loanId: LOAN_ID, amount: 50000 }))).json()) as {
      data: { prepayment: number };
    };

    // 50,000 rupees is 5,000,000 paise, and not 50,000.
    expect(body.data.prepayment).toBe(5_000_000);
  });

  it('reports a saving with the numbers the simulator produced', async () => {
    authed();
    loadLoanMock.mockResolvedValue(loan);

    const body = (await (await POST(request({ loanId: LOAN_ID, amount: 100000 }))).json()) as {
      data: { interestSaved: number; monthsSaved: number; closesLoan: boolean };
    };

    expect(body.data.interestSaved).toBeGreaterThan(0);
    expect(body.data.monthsSaved).toBeGreaterThan(0);
    expect(body.data.closesLoan).toBe(false);
  });

  it('says the loan closes when the prepayment covers it', async () => {
    authed();
    loadLoanMock.mockResolvedValue(loan);

    // 6,00,000 rupees against a 5,00,000 balance closes it.
    const body = (await (await POST(request({ loanId: LOAN_ID, amount: 600000 }))).json()) as {
      data: { closesLoan: boolean; newMonths: number };
    };

    expect(body.data.closesLoan).toBe(true);
    expect(body.data.newMonths).toBe(0);
  });

  it('passes the loan rate through as the break-even return', async () => {
    authed();
    loadLoanMock.mockResolvedValue({ ...loan, annualRate: 14 });

    const body = (await (await POST(request({ loanId: LOAN_ID, amount: 50000 }))).json()) as {
      data: { breakEvenAnnualReturnPercent: number };
    };

    expect(body.data.breakEvenAnnualReturnPercent).toBe(14);
  });

  it('answers 404 for a loan the caller cannot see', async () => {
    authed();
    loadLoanMock.mockResolvedValue(null);

    const response = await POST(request({ loanId: LOAN_ID, amount: 50000 }));
    expect(response.status).toBe(404);
  });

  it('rejects a zero or negative prepayment', async () => {
    authed();

    for (const amount of [0, -5000]) {
      const response = await POST(request({ loanId: LOAN_ID, amount }));
      expect(response.status).toBe(422);
    }

    expect(loadLoanMock).not.toHaveBeenCalled();
  });

  it('rejects a malformed loan id before reading a row', async () => {
    authed();

    const response = await POST(request({ loanId: 'not-a-uuid', amount: 5000 }));
    expect(response.status).toBe(422);
    expect(loadLoanMock).not.toHaveBeenCalled();
  });
});
