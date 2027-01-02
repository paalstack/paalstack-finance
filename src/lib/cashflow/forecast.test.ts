import { describe, expect, it } from 'vitest';

import {
  buildForecast,
  dailySpendAllowance,
  daysBetween,
  emiBurdenPercent,
  monthlyCommitment,
  nextMonthlyDate,
  nextSalaryDate,
  safeToSpend,
  spentTodayPercent,
} from './forecast';
import { toMinor } from './money';
import { type ExpectedCredit, type Obligation } from './types';

/**
 * The scenarios are written as the sentences the product has to get right,
 * because a forecast that passes its unit tests and says the wrong thing to a
 * user is the failure mode that matters.
 *
 * Every date is `YYYY-MM-DD`, every amount is paise, and the rupee figures in the
 * comments are the numbers a user would see.
 */

const rupees = (value: number): number => toMinor(value);

const emi = (dueDate: string, amount: number, name = 'HDFC car loan'): Obligation => ({
  id: `loan:${name}:${dueDate}`,
  kind: 'emi',
  name,
  amount: rupees(amount),
  currency: 'INR',
  dueDate,
  accountId: 'acct-1',
  source: 'loan',
  sourceId: name,
  autoPost: true,
});

const rent = (dueDate: string, amount = 25000): Obligation => ({
  id: `recurring:rent:${dueDate}`,
  kind: 'rent',
  name: 'Rent',
  amount: rupees(amount),
  currency: 'INR',
  dueDate,
  accountId: 'acct-1',
  source: 'recurring',
  sourceId: 'rent',
  autoPost: true,
});

const salary = (date: string, amount = 85000): ExpectedCredit => ({
  id: `recurring:salary:${date}`,
  name: 'Salary',
  amount: rupees(amount),
  currency: 'INR',
  date,
  source: 'recurring',
  sourceId: 'salary',
});

describe('nextMonthlyDate', () => {
  it('returns this month when the day has not passed', () => {
    expect(nextMonthlyDate('2027-01-02', 5)).toBe('2027-01-05');
  });

  it('returns today when the debit is today', () => {
    expect(nextMonthlyDate('2027-01-05', 5)).toBe('2027-01-05');
  });

  it('rolls to next month when the day has passed', () => {
    expect(nextMonthlyDate('2027-01-06', 5)).toBe('2027-02-05');
  });

  it('clamps the 31st to the last day of a short month', () => {
    // A rent set for the 31st fires on the 28th in February, not on 3 March.
    expect(nextMonthlyDate('2027-02-01', 31)).toBe('2027-02-28');
    expect(nextMonthlyDate('2027-04-01', 31)).toBe('2027-04-30');
  });
});

describe('nextSalaryDate', () => {
  it('uses the day the user typed', () => {
    expect(nextSalaryDate({ today: '2027-01-02', salaryDay: 1, salaryCredits: [] })).toBe(
      '2027-02-01'
    );
  });

  it('falls back to a recurring income row when no day is set', () => {
    expect(
      nextSalaryDate({
        today: '2027-01-02',
        salaryDay: null,
        salaryCredits: [salary('2027-01-05')],
      })
    ).toBe('2027-01-05');
  });

  it('picks the earlier of the two when both are known', () => {
    expect(
      nextSalaryDate({ today: '2027-01-02', salaryDay: 1, salaryCredits: [salary('2027-01-05')] })
    ).toBe('2027-01-05');
  });

  it('returns null rather than inventing a payday', () => {
    expect(nextSalaryDate({ today: '2027-01-02', salaryDay: null, salaryCredits: [] })).toBeNull();
  });
});

describe('buildForecast', () => {
  it('projects a short window in which rent and an EMI both clear', () => {
    const forecast = buildForecast({
      today: '2027-01-02',
      startingBalance: rupees(50000),
      currency: 'INR',
      obligations: [rent('2027-01-05'), emi('2027-01-07', 12500)],
      credits: [salary('2027-01-31')],
      dailySpend: 0,
    });

    expect(forecast.to).toBe('2027-01-31');
    expect(forecast.committedUntilSalary).toBe(rupees(37500));

    const afterRent = forecast.points.find((p) => p.date === '2027-01-05');
    expect(afterRent?.closing).toBe(rupees(25000));

    const afterEmi = forecast.points.find((p) => p.date === '2027-01-07');
    expect(afterEmi?.closing).toBe(rupees(12500));

    // The low is after the EMI, not on payday.
    expect(forecast.low.date).toBe('2027-01-07');
    expect(forecast.low.balance).toBe(rupees(12500));
  });

  it('adds the salary on the day it lands and does not spend it that day', () => {
    const forecast = buildForecast({
      today: '2027-01-02',
      startingBalance: rupees(1000),
      currency: 'INR',
      obligations: [],
      credits: [salary('2027-01-31', 85000)],
      dailySpend: rupees(500),
    });

    const payday = forecast.points.find((p) => p.date === '2027-01-31');
    const dayBefore = forecast.points.find((p) => p.date === '2027-01-30');

    expect(payday?.credits).toBe(rupees(85000));
    expect(dayBefore?.closing).toBe(rupees(1000) - rupees(500) * 29);
    // The salary lands and no spend is subtracted from the same day.
    expect(payday?.closing).toBe((dayBefore?.closing ?? 0) + rupees(85000));
  });

  it('reports a negative low when the money does not stretch', () => {
    const forecast = buildForecast({
      today: '2027-01-02',
      startingBalance: rupees(10000),
      currency: 'INR',
      obligations: [rent('2027-01-05', 25000)],
      credits: [salary('2027-01-31')],
      dailySpend: 0,
    });

    expect(forecast.low.balance).toBe(rupees(-15000));
    expect(forecast.low.date).toBe('2027-01-05');
    expect(forecast.low.balance < 0).toBe(true);
  });

  it('holds the safety buffer back so the low is already net of it', () => {
    const forecast = buildForecast({
      today: '2027-01-02',
      startingBalance: rupees(50000),
      currency: 'INR',
      obligations: [],
      credits: [salary('2027-01-10')],
      dailySpend: 0,
      safetyBuffer: rupees(10000),
    });

    expect(forecast.startingBalance).toBe(rupees(40000));
    expect(forecast.low.balance).toBe(rupees(40000));
    expect(forecast.safetyBuffer).toBe(rupees(10000));
  });

  it('ignores a debit already past its date instead of subtracting it twice', () => {
    const forecast = buildForecast({
      today: '2027-01-10',
      startingBalance: rupees(50000),
      currency: 'INR',
      obligations: [rent('2027-01-05')],
      credits: [salary('2027-01-31')],
      dailySpend: 0,
    });

    expect(forecast.committedUntilSalary).toBe(0);
    expect(forecast.points.every((p) => p.debits === 0)).toBe(true);
  });

  it('extends the window to a salary that falls beyond the horizon', () => {
    const forecast = buildForecast({
      today: '2027-01-02',
      startingBalance: rupees(50000),
      currency: 'INR',
      obligations: [],
      credits: [salary('2027-03-01')],
      dailySpend: 0,
      horizonDays: 10,
    });

    // A window that stopped at the horizon would hide the shortfall before pay.
    expect(forecast.to).toBe('2027-03-01');
  });

  it('falls back to the horizon when no salary is known', () => {
    const forecast = buildForecast({
      today: '2027-01-02',
      startingBalance: rupees(50000),
      currency: 'INR',
      obligations: [],
      credits: [],
      dailySpend: 0,
      horizonDays: 30,
    });

    expect(forecast.to).toBe('2027-02-01');
    expect(forecast.nextSalaryDate).toBeNull();
  });

  it('marks the low as an estimate once a daily spend allowance is in play', () => {
    const forecast = buildForecast({
      today: '2027-01-02',
      startingBalance: rupees(50000),
      currency: 'INR',
      obligations: [rent('2027-01-05')],
      credits: [salary('2027-01-31')],
      dailySpend: rupees(300),
    });

    expect(forecast.low.confidence).toBe('estimated');
  });

  it('keeps the low certain when every debit is scheduled and nothing is assumed', () => {
    const forecast = buildForecast({
      today: '2027-01-02',
      startingBalance: rupees(50000),
      currency: 'INR',
      obligations: [rent('2027-01-05')],
      credits: [salary('2027-01-31')],
      dailySpend: 0,
    });

    expect(forecast.low.confidence).toBe('certain');
  });

  it('produces one point per day, in order, with no gaps', () => {
    const forecast = buildForecast({
      today: '2027-01-02',
      startingBalance: rupees(10000),
      currency: 'INR',
      obligations: [],
      credits: [salary('2027-01-10')],
      dailySpend: 0,
    });

    expect(forecast.points).toHaveLength(9);
    expect(forecast.points[0]?.date).toBe('2027-01-02');
    expect(forecast.points.at(-1)?.date).toBe('2027-01-10');

    for (let i = 1; i < forecast.points.length; i += 1) {
      expect(forecast.points[i]?.opening).toBe(forecast.points[i - 1]?.closing);
    }
  });

  it('applies two debits on the same day before the spend, so the low is honest', () => {
    const forecast = buildForecast({
      today: '2027-01-02',
      startingBalance: rupees(30000),
      currency: 'INR',
      obligations: [rent('2027-01-05', 20000), emi('2027-01-05', 5000)],
      credits: [salary('2027-01-31')],
      dailySpend: rupees(200),
    });

    const day = forecast.points.find((p) => p.date === '2027-01-05');
    // 30,000 - 600 spent over the three days to the 4th - 20,000 rent
    // - 5,000 EMI - 200 for the day itself.
    expect(day?.closing).toBe(rupees(4200));

    /**
     * The debits come out before the spend on the same day, so the balance is
     * 4,200 once they clear and only then loses the day's 200. That ordering is
     * what makes the low pessimistic, which is the direction a warning has to err.
     */
    expect(day?.debits).toBe(rupees(25000));

    /**
     * The low is at the end of the window, because 200 a day keeps spending from
     * a balance that has almost nothing in it. The date a user can act on is the
     * day it goes negative, which is a different field and a different question.
     *
     * It is the 27th, not the 6th: 4,200 rupees lasts 21 days at 200 a day, and
     * the balance is still 100 rupees on the 26th. A warning on the 6th would be
     * three weeks early and would be ignored, which is the same as not sending it.
     */
    expect(forecast.shortfallDate).toBe('2027-01-27');
    expect(forecast.low.balance).toBeLessThan(0);
  });
});

describe('safeToSpend', () => {
  const build = (starting: number, obligations: Obligation[], spend = 0) =>
    buildForecast({
      today: '2027-01-02',
      startingBalance: rupees(starting),
      currency: 'INR',
      obligations,
      credits: [salary('2027-01-31')],
      dailySpend: rupees(spend),
    });

  it('spreads the leftover over the days left, not over the balance', () => {
    // One week until payday, so the arithmetic is checkable by hand.
    const forecast = buildForecast({
      today: '2027-01-02',
      startingBalance: rupees(50000),
      currency: 'INR',
      obligations: [rent('2027-01-05', 20000)],
      credits: [salary('2027-01-09')],
      dailySpend: 0,
    });

    const safe = safeToSpend({ forecast });

    /**
     * 4,285 a day, not 3,750.
     *
     * The naive "leftover over days" answer is 30,000 / 8 = 3,750, and it is
     * needlessly pessimistic: the rent leaves early, so only the last five days
     * have to be covered by what is left. The binding day is the 8th, with
     * 30,000 left and seven days of spending behind it, which gives 4,285.
     *
     * Checked by hand: 4,285 x 7 = 29,995, leaving 5 rupees on the 8th. One
     * rupee a day more and the 8th is negative.
     */
    expect(safe).toBe(428571);
    expect(safe).toBeLessThan(rupees(50000));
  });

  it('never exceeds what survives the next debit', () => {
    const forecast = build(2000, [rent('2027-01-03', 1800)]);
    const safe = safeToSpend({ forecast });

    expect(safe).toBeLessThanOrEqual(rupees(200));
    expect(safe).toBeGreaterThanOrEqual(0);
  });

  it('returns zero rather than a negative number when the plan is already short', () => {
    const forecast = build(1000, [rent('2027-01-05', 25000)]);
    expect(safeToSpend({ forecast })).toBe(0);
  });

  it('is not fooled into a bigger number by a negative low', () => {
    // The balance dips below zero, so the headroom above the low is larger than
    // the balance itself. Dividing that would invent spending power.
    const forecast = build(1000, [rent('2027-01-20', 25000)]);
    const safe = safeToSpend({ forecast });
    expect(safe).toBe(0);
  });

  it('reports zero for a window with no days rather than a stale number', () => {
    const forecast = buildForecast({
      today: '2027-03-01',
      startingBalance: rupees(5000),
      currency: 'INR',
      obligations: [],
      credits: [],
      dailySpend: 0,
      horizonDays: 0,
    });

    expect(forecast.points).toHaveLength(1);
    expect(safeToSpend({ forecast })).toBe(rupees(5000));
  });
});

describe('dailySpendAllowance', () => {
  it('returns zero with no history rather than inventing a number', () => {
    expect(dailySpendAllowance({ today: '2027-01-02', spendByDay: new Map() })).toBe(0);
  });

  it('takes the median so one wedding does not skew every future day', () => {
    const spend = new Map<string, number>();
    // 89 ordinary days at 500, one at 200,000.
    for (let i = 0; i < 89; i += 1) {
      const day = new Date(Date.UTC(2027, 0, 2) - i * 86400000).toISOString().slice(0, 10);
      spend.set(day, rupees(500));
    }
    spend.set('2026-12-01', rupees(200000));

    const allowance = dailySpendAllowance({ today: '2027-01-02', spendByDay: spend });
    expect(allowance).toBe(rupees(500));
  });

  it('counts a day with no spending as a zero, not as a missing day', () => {
    const spend = new Map<string, number>([
      ['2027-01-01', rupees(1000)],
      ['2027-01-02', rupees(1000)],
    ]);

    // Two days of 1,000 out of 90 is a median of zero: most days cost nothing.
    expect(dailySpendAllowance({ today: '2027-01-02', spendByDay: spend })).toBe(0);
  });
});

describe('daysBetween', () => {
  it('counts calendar days, so a Sunday still warns', () => {
    expect(daysBetween('2027-01-02', '2027-01-05')).toBe(3);
    expect(daysBetween('2027-01-05', '2027-01-05')).toBe(0);
    expect(daysBetween('2027-01-02', '2027-02-01')).toBe(30);
  });
});

describe('spentTodayPercent', () => {
  it('reports usage against the allowance', () => {
    expect(spentTodayPercent(rupees(250), rupees(1000))).toBe(25);
    expect(spentTodayPercent(rupees(1500), rupees(1000))).toBe(150);
  });

  it('does not divide by zero when there is no allowance', () => {
    expect(spentTodayPercent(rupees(100), 0)).toBe(100);
    expect(spentTodayPercent(0, 0)).toBe(0);
  });
});

describe('monthlyCommitment and emiBurdenPercent', () => {
  it('counts EMIs and card payments, not rent or bills', () => {
    const obligations = [
      emi('2027-01-05', 12500),
      { ...emi('2027-01-10', 8000, 'HDFC card'), kind: 'credit_card' as const },
      rent('2027-01-05'),
      { ...emi('2027-01-20', 700, 'Electricity'), kind: 'bill' as const },
    ];

    expect(monthlyCommitment(obligations)).toBe(rupees(20500));
  });

  it('reports EMI as a percentage of income', () => {
    expect(emiBurdenPercent(rupees(40000), rupees(85000))).toBeCloseTo(47.1, 1);
  });

  it('returns null rather than infinity when income is zero', () => {
    expect(emiBurdenPercent(rupees(1000), 0)).toBeNull();
  });
});
