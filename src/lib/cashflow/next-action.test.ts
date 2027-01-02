import { describe, expect, it } from 'vitest';

import { detectBounceRisk } from './bounce-risk';
import { buildForecast } from './forecast';
import { toMinor } from './money';
import { chooseNextAction, daysUntilSalary, describeSafeToSpend } from './next-action';
import { type ExpectedCredit, type Obligation } from './types';

type Minor = number;

const rupees = (value: number): Minor => toMinor(value);

const debit = (
  dueDate: string,
  amount: number,
  name: string,
  kind: Obligation['kind'] = 'emi'
): Obligation => ({
  id: `${kind}:${name}:${dueDate}`,
  kind,
  name,
  amount: rupees(amount),
  currency: 'INR',
  dueDate,
  accountId: 'acct-1',
  source: 'recurring',
  sourceId: name,
  autoPost: true,
});

const pay = (date: string, amount = 85000): ExpectedCredit => ({
  id: `salary:${date}`,
  name: 'Salary',
  amount: rupees(amount),
  currency: 'INR',
  date,
  source: 'recurring',
  sourceId: 'salary',
});

const scenario = ({
  balance,
  obligations = [],
  credits = [pay('2027-01-31')],
  dailySpend = 0,
  today = '2027-01-02',
}: {
  balance: number;
  obligations?: Obligation[];
  credits?: ExpectedCredit[];
  dailySpend?: number;
  today?: string;
}) => {
  const forecast = buildForecast({
    today,
    startingBalance: rupees(balance),
    currency: 'INR',
    obligations,
    credits,
    dailySpend: rupees(dailySpend),
  });

  const risks = detectBounceRisk({ forecast, today });
  return { forecast, risks };
};

describe('chooseNextAction', () => {
  it('leads with the debit that bounces, naming the amount to move', () => {
    const { forecast, risks } = scenario({
      balance: 10000,
      obligations: [debit('2027-01-05', 25000, 'Rent', 'rent')],
    });

    const action = chooseNextAction({
      currency: 'INR',
      forecast,
      risks,
      safeToSpend: 0,
      spentToday: 0,
    });

    expect(action.urgency).toBe('today');
    expect(action.title).toContain('15,000');
    expect(action.title).toContain('rent');
    expect(action.title).toContain('in 3 days');
    expect(action.detail).toContain('25,000');
    expect(action.costIfIgnored).toBe(rupees(15000));
  });

  it('calls a debit due today urgent', () => {
    const { forecast, risks } = scenario({
      balance: 500,
      obligations: [debit('2027-01-02', 25000, 'Rent', 'rent')],
    });

    const action = chooseNextAction({
      currency: 'INR',
      forecast,
      risks,
      safeToSpend: 0,
      spentToday: 0,
    });

    expect(action.urgency).toBe('now');
    expect(action.title).toContain('today');
  });

  it('prefers the largest shortfall over the earliest small one', () => {
    /**
     * A 300 rupee bill tomorrow and a 40,000 EMI the day after. Both are inside
     * the window; telling the user to top up for the bill is correct and useless.
     */
    const { forecast, risks } = scenario({
      balance: 100,
      obligations: [
        debit('2027-01-03', 300, 'Broadband', 'bill'),
        debit('2027-01-04', 40000, 'Home loan', 'emi'),
      ],
    });

    const action = chooseNextAction({
      currency: 'INR',
      forecast,
      risks,
      safeToSpend: 0,
      spentToday: 0,
    });

    expect(action.title).toContain('EMI');
    expect(action.costIfIgnored).toBeGreaterThan(rupees(39000));
  });

  it('reports how much has to be moved, not the sum of every shortfall', () => {
    const { forecast, risks } = scenario({
      balance: 1000,
      obligations: [debit('2027-01-03', 4000, 'EMI one'), debit('2027-01-03', 2000, 'EMI two')],
    });

    const action = chooseNextAction({
      currency: 'INR',
      forecast,
      risks,
      safeToSpend: 0,
      spentToday: 0,
    });

    expect(action.title).toContain('5,000');
  });

  it('falls through to overspend when nothing is about to bounce', () => {
    const { forecast, risks } = scenario({ balance: 50000 });

    const action = chooseNextAction({
      currency: 'INR',
      forecast,
      risks,
      safeToSpend: rupees(1000),
      spentToday: rupees(1400),
    });

    expect(action.id).toBe('overspend');
    expect(action.title).toContain('400');
    expect(action.urgency).toBe('today');
  });

  it('offers the subscription leak on a quiet day', () => {
    const { forecast, risks } = scenario({ balance: 50000 });

    const action = chooseNextAction({
      currency: 'INR',
      forecast,
      risks,
      safeToSpend: rupees(1000),
      spentToday: rupees(200),
      leak: { name: 'Netflix', amount: rupees(649) },
    });

    expect(action.id).toBe('leak:Netflix');
    expect(action.urgency).toBe('this_week');
    expect(action.title).toContain('Netflix');
  });

  it('says nothing needs you, and anchors it to the next real debit', () => {
    const { forecast, risks } = scenario({
      balance: 50000,
      obligations: [debit('2027-01-20', 5000, 'Car loan', 'emi')],
    });

    const action = chooseNextAction({
      currency: 'INR',
      forecast,
      risks,
      safeToSpend: rupees(2000),
      spentToday: rupees(100),
    });

    expect(action.id).toBe('clear');
    expect(action.urgency).toBe('none');
    expect(action.title).toBe('Nothing needs you today');
    expect(action.detail).toContain('Car loan');
    expect(action.detail).toContain('2027-01-20');
    expect(action.costIfIgnored).toBeNull();
  });

  it('does not claim nothing is scheduled when nothing is', () => {
    const { forecast, risks } = scenario({ balance: 50000 });

    const action = chooseNextAction({
      currency: 'INR',
      forecast,
      risks,
      safeToSpend: rupees(2000),
      spentToday: 0,
    });

    expect(action.id).toBe('clear');
    expect(action.detail).not.toContain('next debit is');
  });

  it('keeps the amount and the sentence in the same currency format', () => {
    const { forecast, risks } = scenario({
      balance: 10000,
      obligations: [debit('2027-01-05', 25000, 'Rent', 'rent')],
    });

    const action = chooseNextAction({
      currency: 'INR',
      forecast,
      risks,
      safeToSpend: 0,
      spentToday: 0,
    });

    // Indian grouping, not 15,000 written as 15000 or $15,000.
    expect(action.title).toContain('₹15,000');
  });
});

describe('describeSafeToSpend', () => {
  it('names the daily figure and the days left', () => {
    expect(
      describeSafeToSpend({
        amount: rupees(1428),
        currency: 'INR',
        daysUntilSalary: 9,
        hasSalaryDate: true,
      })
    ).toBe('₹1,428 a day for the next 9 days, until salary.');
  });

  it('uses the singular for one day left', () => {
    expect(
      describeSafeToSpend({
        amount: rupees(500),
        currency: 'INR',
        daysUntilSalary: 1,
        hasSalaryDate: true,
      })
    ).toContain('next 1 day,');
  });

  it('says plainly when nothing is safe to spend', () => {
    expect(
      describeSafeToSpend({
        amount: 0,
        currency: 'INR',
        daysUntilSalary: 12,
        hasSalaryDate: true,
      })
    ).toContain('Nothing is safe to spend today');
  });

  it('does not invent a payday when none is known', () => {
    const sentence = describeSafeToSpend({
      amount: rupees(800),
      currency: 'INR',
      daysUntilSalary: null,
      hasSalaryDate: false,
    });

    expect(sentence).toBe('₹800 a day keeps every scheduled debit covered.');
    expect(sentence).not.toContain('salary');
  });
});

describe('daysUntilSalary', () => {
  it('counts the days to the payday the forecast found', () => {
    const { forecast } = scenario({ balance: 1000, credits: [pay('2027-01-09')] });
    expect(daysUntilSalary('2027-01-02', forecast)).toBe(7);
  });

  it('returns null when no payday is known', () => {
    const { forecast } = scenario({ balance: 1000, credits: [] });
    expect(daysUntilSalary('2027-01-02', forecast)).toBeNull();
  });
});
