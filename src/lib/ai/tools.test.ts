// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The guardian tools.
 *
 * The assistant's system prompt tells it to lead with safe-to-spend and the bounce
 * risk. Until these four tools existed it could not read either, so the prompt was
 * instructing the model to do something impossible and the model would have filled the
 * gap by guessing. That is the failure this file guards: every number the assistant
 * states has to come back from a tool, and the tool has to come back from the engine.
 *
 * What is asserted, and why each one is not obvious:
 *
 *   - `userId` is closed over, never an input. A model that can name the user can read
 *     somebody else's ledger by asking nicely.
 *   - The engine is called, not reimplemented. A tool that summed its own rows would be
 *     the one place the integer-paise discipline could be broken without a test failing.
 *   - "No accounts" is a distinct answer, not zeros. A model handed `safeToSpend: "0.00"`
 *     for a user with no data would tell them they have nothing to spend, which is a
 *     confident lie about their money.
 */

const buildHomeSummaryMock = vi.fn();
const loadCalendarMonthMock = vi.fn();
const loadDebtPlanMock = vi.fn();
const loadLeakAuditMock = vi.fn();

vi.mock('@/lib/cashflow/home', () => ({
  buildHomeSummary: (...args: unknown[]) => buildHomeSummaryMock(...args),
}));

vi.mock('@/lib/cashflow/calendar-query', () => ({
  loadCalendarMonth: (...args: unknown[]) => loadCalendarMonthMock(...args),
}));

vi.mock('@/lib/cashflow/debt-query', () => ({
  loadDebtPlan: (...args: unknown[]) => loadDebtPlanMock(...args),
}));

vi.mock('@/lib/cashflow/leak-query', () => ({
  loadLeakAudit: (...args: unknown[]) => loadLeakAuditMock(...args),
}));

vi.mock('@/lib/db', () => ({ db: {} }));

vi.mock('@/lib/utils/today', () => ({ todayInIndia: () => '2027-01-02' }));

const { createFinanceTools } = await import('./tools');

const USER_ID = '11111111-1111-4111-8111-111111111111';

const homeSummary = {
  today: '2027-01-02',
  currency: 'INR',
  safeToSpend: '239100',
  safeToSpendDisplay: '2391.00',
  safeToSpendSentence: 'You can spend about ₹2,391 a day until salary on the 5th.',
  daysUntilSalary: 3,
  nextSalaryDate: '2027-01-05',
  nextDebit: {
    id: 'ob-1',
    name: 'HDFC home loan EMI',
    kind: 'emi' as const,
    amount: '1850000',
    currency: 'INR',
    dueDate: '2027-01-05',
    daysUntil: 3,
    risk: 'confirmed' as const,
    shortfall: '50000',
  },
  projectedLow: '11000000',
  projectedLowDisplay: '110000.00',
  projectedLowDate: '2027-01-05',
  projectedLowConfidence: 'certain' as const,
  shortfallDate: null,
  fundingNeeded: '50000',
  fundingNeededDisplay: '500.00',
  totalBalance: '12850000',
  totalBalanceDisplay: '128500.00',
  committedUntilSalary: '1850000',
  committedUntilSalaryDisplay: '18500.00',
  safetyBuffer: '1000000',
  safetyBufferDisplay: '10000.00',
  action: {
    id: 'fund-emi',
    urgency: 'now' as const,
    title: 'Move ₹500 into HDFC Salary Account',
    detail: 'The home loan EMI is due on the 5th.',
    href: '/home',
    cta: 'See it',
    costIfIgnored: 50000,
    costIfIgnoredDisplay: '500.00',
  },
  atRiskCount: 1,
  coveredCount: 0,
  isEmpty: false,
  forecast: { from: '2027-01-02', to: '2027-01-05', points: [] },
};

/**
 * The AI SDK's `tool()` returns an object with `execute`. Calling it directly is the
 * same path the model's tool call takes, minus the model.
 */
const run = async <T>(fn: unknown, input: T) => {
  const callable = fn as { execute: (input: T, options: unknown) => Promise<unknown> };
  return (await callable.execute(input, { toolCallId: 'call-1', messages: [] })) as Record<
    string,
    unknown
  >;
};

describe('guardian tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    buildHomeSummaryMock.mockResolvedValue(homeSummary);
  });

  describe('getSafeToSpend', () => {
    it('reads the same summary the home screen reads', async () => {
      const tools = createFinanceTools(USER_ID);

      const result = await run(tools.getSafeToSpend, {});

      expect(buildHomeSummaryMock).toHaveBeenCalledWith(USER_ID);
      expect(result.safeToSpend).toBe('2391.00');
      expect(result.shortfallDate).toBeNull();
    });

    it('carries the next debit with its risk state, not just its amount', async () => {
      const tools = createFinanceTools(USER_ID);

      const result = await run(tools.getSafeToSpend, {});
      const debit = result.nextDebit as Record<string, unknown>;

      // The risk state is the point: "₹18,500 due on the 5th" is a calendar entry,
      // "and it will bounce" is the product.
      expect(debit.risk).toBe('confirmed');
      expect(debit.daysUntil).toBe(3);
      /**
       * `formatMinor` drops `.00` on a whole amount on purpose - `₹42,000.00` in a
       * headline is noise - so the assertion is on the form the model will actually
       * read, not on a fixed two-decimal shape.
       */
      expect(debit.shortfall).toBe('₹500');
    });

    it('says there is nothing to forecast rather than reporting zeros', async () => {
      buildHomeSummaryMock.mockResolvedValue({ ...homeSummary, isEmpty: true });
      const tools = createFinanceTools(USER_ID);

      const result = await run(tools.getSafeToSpend, {});

      expect(result.hasAccounts).toBe(false);
      expect(result.safeToSpend).toBeUndefined();
      expect(String(result.message)).toContain('no accounts');
    });

    it('passes the action through with its cost', async () => {
      const tools = createFinanceTools(USER_ID);

      const result = await run(tools.getSafeToSpend, {});
      const action = result.nextAction as Record<string, unknown>;

      expect(action.urgency).toBe('now');
      expect(action.costIfIgnored).toBe('500.00');
    });
  });

  describe('getUpcomingObligations', () => {
    beforeEach(() => {
      loadCalendarMonthMock.mockResolvedValue({
        month: '2027-01',
        from: '2027-01-01',
        to: '2027-01-31',
        entries: [
          {
            id: 'ob-1',
            name: 'HDFC home loan EMI',
            kind: 'emi',
            amount: 1850000,
            currency: 'INR',
            dueDate: '2027-01-05',
            daysUntil: 3,
            isPast: false,
            posted: false,
          },
        ],
        totalsByKind: {
          emi: 1850000,
          credit_card: 0,
          rent: 0,
          bill: 0,
          sip: 0,
          insurance: 0,
          other: 0,
        },
        total: 1850000,
        remainingTotal: 1850000,
        truncated: false,
      });
    });

    it('formats money for the model and leaves zero kinds out', async () => {
      const tools = createFinanceTools(USER_ID);

      const result = await run(tools.getUpcomingObligations, {});
      const byKind = result.byKind as Record<string, string>;

      expect(byKind.emi).toBe('₹18,500');
      // A kind with nothing due is noise in a prompt and a distraction in an answer.
      expect(byKind.sip).toBeUndefined();
    });

    it('defaults to the current month in India', async () => {
      const tools = createFinanceTools(USER_ID);

      await run(tools.getUpcomingObligations, {});

      expect(loadCalendarMonthMock).toHaveBeenCalledWith(USER_ID, {
        month: undefined,
        today: '2027-01-02',
      });
    });

    it('passes a requested month through', async () => {
      const tools = createFinanceTools(USER_ID);

      await run(tools.getUpcomingObligations, { month: '2027-03' });

      expect(loadCalendarMonthMock).toHaveBeenCalledWith(
        USER_ID,
        expect.objectContaining({ month: '2027-03' })
      );
    });
  });

  describe('getDebtPlan', () => {
    beforeEach(() => {
      loadDebtPlanMock.mockResolvedValue({
        currency: 'INR',
        order: [
          {
            loanId: 'loan-1',
            name: 'HDFC home loan',
            annualRate: 8.75,
            outstanding: 3180500000,
            outstandingDisplay: '31805000.00',
            emi: 1850000,
            emiDisplay: '18500.00',
            rank: 1,
            monthsRemaining: null,
            totalInterest: 0,
            totalInterestDisplay: '0.00',
            neverRepaid: true,
          },
        ],
        monthlyOutflow: 1850000,
        monthlyOutflowDisplay: '18500.00',
        baselineInterest: 0,
        baselineInterestDisplay: '0.00',
        baselineMonths: 0,
        totalOutstanding: 3180500000,
        totalOutstandingDisplay: '31805000.00',
        strategy: 'avalanche',
        prepaymentExample: {
          loanName: 'HDFC home loan',
          amount: 5000000,
          amountDisplay: '50000.00',
          interestSaved: 1200000,
          interestSavedDisplay: '12000.00',
          monthsSaved: 4,
          breakEvenAnnualReturnPercent: 8.75,
        },
      });
    });

    it('surfaces a loan that never repays instead of hiding it', async () => {
      const tools = createFinanceTools(USER_ID);

      const result = await run(tools.getDebtPlan, { strategy: 'avalanche' });
      const order = result.order as Record<string, unknown>[];

      expect(order[0]?.neverRepays).toBe(true);
    });

    it('attaches the arithmetic-only note to the prepayment comparison', async () => {
      const tools = createFinanceTools(USER_ID);

      const result = await run(tools.getDebtPlan, { strategy: 'avalanche' });
      const example = result.prepaymentExample as Record<string, unknown>;

      // The line between explaining a number and giving investment advice lives in
      // this string, and it travels with the data so no caller can drop it.
      expect(String(example.note).toLowerCase()).toContain('do not tell the user which to choose');
      expect(example.breakEvenAnnualReturnPercent).toBe(8.75);
    });

    it('passes the strategy through to the engine', async () => {
      const tools = createFinanceTools(USER_ID);

      await run(tools.getDebtPlan, { strategy: 'snowball' });

      expect(loadDebtPlanMock).toHaveBeenCalledWith(USER_ID, { strategy: 'snowball' });
    });
  });

  describe('getSubscriptionLeaks', () => {
    it('reports not-enough-history as its own answer', async () => {
      loadLeakAuditMock.mockResolvedValue({
        candidates: [],
        biggest: null,
        monthlyTotal: 0,
        annualTotal: 0,
        insufficientHistory: true,
      });
      const tools = createFinanceTools(USER_ID);

      const result = await run(tools.getSubscriptionLeaks, {});

      expect(result.insufficientHistory).toBe(true);
      expect(result.monthlyTotal).toBeUndefined();
    });

    it('formats each leak with the annual cost, which is the number that makes people act', async () => {
      loadLeakAuditMock.mockResolvedValue({
        candidates: [
          {
            id: 'sub-1',
            name: 'netflix',
            amount: 64900,
            currency: 'INR',
            frequency: 'monthly',
            monthlyEquivalent: 64900,
            occurrences: 6,
            lastChargedOn: '2026-12-28',
            reason: 'repeats_unused',
            confidence: 80,
            annualCost: 778800,
          },
        ],
        biggest: null,
        monthlyTotal: 64900,
        annualTotal: 778800,
        insufficientHistory: false,
      });
      const tools = createFinanceTools(USER_ID);

      const result = await run(tools.getSubscriptionLeaks, {});
      const candidates = result.candidates as Record<string, unknown>[];

      expect(result.annualTotal).toBe('₹7,788');
      expect(candidates[0]?.annualCost).toBe('₹7,788');
      expect(candidates[0]?.reason).toBe('repeats_unused');
    });
  });

  describe('the user id', () => {
    it('is closed over, so no tool accepts one as input', () => {
      const tools = createFinanceTools(USER_ID);

      for (const [name, definition] of Object.entries(tools)) {
        const schema = (definition as { inputSchema: { shape?: Record<string, unknown> } })
          .inputSchema;
        expect(Object.keys(schema.shape ?? {}), `${name} must not take a userId`).not.toContain(
          'userId'
        );
      }
    });
  });
});
