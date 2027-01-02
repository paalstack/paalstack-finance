import { describe, expect, it } from 'vitest';

import {
  amortise,
  bestPrepaymentTarget,
  interestPaidSoFar,
  payoffOrder,
  simulatePrepayment,
  surplusImpact,
  totalInterest,
  type LoanInput,
} from './debt';
import { toMinor } from './money';

const rupees = (value: number): Minor => toMinor(value);

type Minor = number;

const loan = (overrides: Partial<LoanInput> = {}): LoanInput => ({
  id: 'loan-1',
  name: 'HDFC car loan',
  principal: rupees(500000),
  outstanding: rupees(500000),
  annualRate: 12,
  emi: rupees(11122),
  ...overrides,
});

/**
 * The reference numbers below are from the standard reducing-balance formula, so
 * a failure here means the arithmetic drifted, not that the expectation was
 * guessed. 5,00,000 at 12% for 60 months is an EMI of about 11,122 and total
 * interest of about 1,67,320.
 */
describe('amortise', () => {
  it('closes a 5,00,000 loan at 12% in about 60 instalments', () => {
    const schedule = amortise({
      outstanding: rupees(500000),
      annualRate: 12,
      emi: rupees(11122),
    });

    expect(schedule.neverRepaid).toBe(false);
    expect(schedule.months).toBeGreaterThan(58);
    expect(schedule.months).toBeLessThan(62);
    expect(schedule.rows.at(-1)?.closingBalance).toBe(0);
  });

  it('splits the first instalment into interest and principal correctly', () => {
    const schedule = amortise({
      outstanding: rupees(500000),
      annualRate: 12,
      emi: rupees(11122),
    });

    const first = schedule.rows[0];
    // 5,00,000 at 12% for one month is 5,000.
    expect(first?.interest).toBe(rupees(5000));
    expect(first?.principal).toBe(rupees(6122));
    expect(first?.closingBalance).toBe(rupees(493878));
  });

  it('has every row split into principal and interest that add up to its EMI', () => {
    const schedule = amortise({
      outstanding: rupees(250000),
      annualRate: 10.5,
      emi: rupees(5400),
    });

    for (const row of schedule.rows) {
      expect(row.principal + row.interest).toBe(row.emi);
    }
  });

  it('has each row open where the previous one closed', () => {
    const schedule = amortise({
      outstanding: rupees(250000),
      annualRate: 10.5,
      emi: rupees(5400),
    });

    for (let i = 1; i < schedule.rows.length; i += 1) {
      expect(schedule.rows[i]?.openingBalance).toBe(schedule.rows[i - 1]?.closingBalance);
    }
  });

  it('sums the rows to the schedule totals, to the paisa', () => {
    const schedule = amortise({
      outstanding: rupees(1234567),
      annualRate: 8.75,
      emi: rupees(25500),
    });

    const summedInterest = schedule.rows.reduce((total, row) => total + row.interest, 0);
    const summedPrincipal = schedule.rows.reduce((total, row) => total + row.principal, 0);

    expect(summedInterest).toBe(schedule.totalInterest);
    expect(summedPrincipal).toBe(schedule.totalPrincipal);
    // The principal repaid must equal what was owed, exactly.
    expect(schedule.totalPrincipal).toBe(rupees(1234567));
  });

  it('reports a loan that never repays rather than a 720-month schedule', () => {
    // 5,00,000 at 18% needs 7,500 a month just for interest.
    const schedule = amortise({
      outstanding: rupees(500000),
      annualRate: 18,
      emi: rupees(7000),
    });

    expect(schedule.neverRepaid).toBe(true);
    expect(schedule.rows).toHaveLength(0);
  });

  it('treats a zero EMI as unrepayable instead of dividing by it', () => {
    const schedule = amortise({ outstanding: rupees(100000), annualRate: 12, emi: 0 });
    expect(schedule.neverRepaid).toBe(true);
    expect(schedule.months).toBe(0);
  });

  it('closes a no-cost EMI with no interest at all', () => {
    const schedule = amortise({
      outstanding: rupees(12000),
      annualRate: 0,
      emi: rupees(1000),
    });

    expect(schedule.totalInterest).toBe(0);
    expect(schedule.months).toBe(12);
    expect(schedule.rows.every((row) => row.interest === 0)).toBe(true);
  });

  it('makes the last instalment the remainder, so the balance lands on zero', () => {
    const schedule = amortise({
      outstanding: rupees(100000),
      annualRate: 11,
      emi: rupees(3000),
    });

    const last = schedule.rows.at(-1);
    expect(last?.closingBalance).toBe(0);
    // The last payment is smaller than a full EMI, which is what a bank does.
    expect(last?.emi).toBeLessThanOrEqual(rupees(3000));
  });
});

describe('totalInterest', () => {
  it('reports lifetime interest from today', () => {
    const interest = totalInterest(loan());
    // About 1.67 lakh on a 5 lakh loan at 12% over 60 months.
    expect(interest).toBeGreaterThan(rupees(160000));
    expect(interest).toBeLessThan(rupees(175000));
  });
});

describe('interestPaidSoFar', () => {
  it('apportions interest to the principal already repaid', () => {
    const paid = interestPaidSoFar({
      originalPrincipal: rupees(500000),
      outstanding: rupees(400000),
      totalInterestOverLife: rupees(167000),
      totalPrincipalOverLife: rupees(500000),
    });

    // A fifth of the principal repaid is about a fifth of the interest.
    expect(paid).toBe(rupees(33400));
  });

  it('is zero on an untouched loan', () => {
    expect(
      interestPaidSoFar({
        originalPrincipal: rupees(500000),
        outstanding: rupees(500000),
        totalInterestOverLife: rupees(167000),
        totalPrincipalOverLife: rupees(500000),
      })
    ).toBe(0);
  });

  it('never goes negative when the balance is larger than the principal', () => {
    expect(
      interestPaidSoFar({
        originalPrincipal: rupees(500000),
        outstanding: rupees(550000),
        totalInterestOverLife: rupees(167000),
        totalPrincipalOverLife: rupees(500000),
      })
    ).toBe(0);
  });
});

describe('payoffOrder', () => {
  const loans = [
    loan({ id: 'a', name: 'Car', annualRate: 9, outstanding: rupees(300000), emi: rupees(8000) }),
    loan({ id: 'b', name: 'Card', annualRate: 36, outstanding: rupees(80000), emi: rupees(6000) }),
    loan({
      id: 'c',
      name: 'Home',
      annualRate: 8.5,
      outstanding: rupees(2500000),
      emi: rupees(25000),
    }),
  ];

  it('puts the most expensive loan first under avalanche', () => {
    const plan = payoffOrder({ loans, strategy: 'avalanche' });
    expect(plan.order.map((o) => o.name)).toEqual(['Card', 'Car', 'Home']);
    expect(plan.order[0]?.rank).toBe(1);
  });

  it('puts the smallest balance first under snowball', () => {
    const plan = payoffOrder({ loans, strategy: 'snowball' });
    expect(plan.order.map((o) => o.name)).toEqual(['Card', 'Car', 'Home']);
  });

  it('sorts by balance rather than rate under snowball', () => {
    const plan = payoffOrder({
      loans: [
        loan({
          id: 'big',
          name: 'Big cheap',
          annualRate: 8,
          outstanding: rupees(900000),
          emi: rupees(20000),
        }),
        loan({
          id: 'small',
          name: 'Small pricey',
          annualRate: 30,
          outstanding: rupees(20000),
          emi: rupees(3000),
        }),
      ],
      strategy: 'snowball',
    });

    expect(plan.order.map((o) => o.name)).toEqual(['Small pricey', 'Big cheap']);
  });

  it('leaves a closed loan out of the plan', () => {
    const plan = payoffOrder({
      loans: [loan({ id: 'x', name: 'Closed', outstanding: 0 }), loan({ id: 'y', name: 'Open' })],
    });

    expect(plan.order.map((o) => o.name)).toEqual(['Open']);
  });

  it('totals the monthly outflow and the baseline interest', () => {
    const plan = payoffOrder({ loans });
    expect(plan.monthlyOutflow).toBe(rupees(39000));
    expect(plan.baselineInterest).toBeGreaterThan(0);
  });

  it('returns an empty plan rather than throwing when there is no debt', () => {
    const plan = payoffOrder({ loans: [] });
    expect(plan.order).toEqual([]);
    expect(plan.monthlyOutflow).toBe(0);
  });
});

describe('simulatePrepayment', () => {
  it('saves months and interest on a real prepayment', () => {
    const result = simulatePrepayment({ loan: loan(), prepayment: rupees(100000) });

    expect(result.monthsSaved).toBeGreaterThan(0);
    expect(result.interestSaved).toBeGreaterThan(0);
    expect(result.newMonths).toBeLessThan(result.baselineMonths);
    expect(result.newInterest).toBeLessThan(result.baselineInterest);
  });

  it('saves more interest the earlier it is paid, which is the point', () => {
    const big = simulatePrepayment({ loan: loan(), prepayment: rupees(200000) });
    const small = simulatePrepayment({ loan: loan(), prepayment: rupees(50000) });

    expect(big.interestSaved).toBeGreaterThan(small.interestSaved);
    expect(big.monthsSaved).toBeGreaterThan(small.monthsSaved);
  });

  it('reports that the loan closes when the prepayment covers the balance', () => {
    const result = simulatePrepayment({ loan: loan(), prepayment: rupees(600000) });

    expect(result.closesLoan).toBe(true);
    expect(result.newMonths).toBe(0);
    expect(result.newInterest).toBe(0);
    expect(result.interestSaved).toBe(result.baselineInterest);
  });

  it('is a no-op for zero, and says so rather than saving nothing silently', () => {
    const result = simulatePrepayment({ loan: loan(), prepayment: 0 });

    expect(result.interestSaved).toBe(0);
    expect(result.monthsSaved).toBe(0);
    expect(result.closesLoan).toBe(false);
  });

  it('reports the loan own rate as the break-even return', () => {
    const result = simulatePrepayment({
      loan: loan({ annualRate: 14 }),
      prepayment: rupees(50000),
    });
    // Prepaying a 14% loan is a guaranteed 14%. Anything else must beat that.
    expect(result.breakEvenAnnualReturnPercent).toBe(14);
  });

  it('never reports negative savings on an unrepayable loan', () => {
    const result = simulatePrepayment({
      loan: loan({ emi: rupees(100) }),
      prepayment: rupees(10000),
    });

    expect(result.interestSaved).toBeGreaterThanOrEqual(0);
    expect(result.monthsSaved).toBeGreaterThanOrEqual(0);
  });
});

describe('bestPrepaymentTarget', () => {
  it('picks the highest-rate loan', () => {
    const target = bestPrepaymentTarget({
      loans: [
        loan({ id: 'a', name: 'Cheap', annualRate: 8, outstanding: rupees(500000) }),
        loan({ id: 'b', name: 'Pricey', annualRate: 24, outstanding: rupees(200000) }),
      ],
      amount: rupees(50000),
    });

    expect(target?.loan.name).toBe('Pricey');
    expect(target?.saving.interestSaved).toBeGreaterThan(0);
  });

  it('returns null with no loans or no money to apply', () => {
    expect(bestPrepaymentTarget({ loans: [], amount: rupees(1000) })).toBeNull();
    expect(bestPrepaymentTarget({ loans: [loan()], amount: 0 })).toBeNull();
  });
});

describe('surplusImpact', () => {
  it('reports the interest a year of surplus would save', () => {
    const impact = surplusImpact({ loans: [loan()], monthlySurplus: rupees(5000), months: 12 });

    expect(impact.applied).toBe(rupees(60000));
    expect(impact.interestSaved).toBeGreaterThan(0);
    expect(impact.targetName).toBe('HDFC car loan');
  });

  it('reports nothing when there is no debt to pay down', () => {
    const impact = surplusImpact({ loans: [], monthlySurplus: rupees(5000) });
    expect(impact).toEqual({ applied: 0, interestSaved: 0, targetName: null });
  });
});
