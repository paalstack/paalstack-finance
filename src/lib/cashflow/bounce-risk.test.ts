import { describe, expect, it } from 'vitest';

import { detectBounceRisk, fundingNeeded, tightDebits } from './bounce-risk';
import { buildForecast } from './forecast';
import { toMinor } from './money';
import { type ExpectedCredit, type Obligation } from './types';

const rupees = (value: number): Minor => toMinor(value);

type Minor = number;

const obligation = (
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

const forecastWith = ({
  today = '2027-01-02',
  balance,
  obligations = [],
  credits = [pay('2027-01-31')],
  dailySpend = 0,
}: {
  today?: string;
  balance: number;
  obligations?: Obligation[];
  credits?: ExpectedCredit[];
  dailySpend?: number;
}) =>
  buildForecast({
    today,
    startingBalance: rupees(balance),
    currency: 'INR',
    obligations,
    credits,
    dailySpend: rupees(dailySpend),
  });

describe('detectBounceRisk', () => {
  it('names the debit that will fail, not just that something will', () => {
    const forecast = forecastWith({
      balance: 10000,
      obligations: [obligation('2027-01-05', 25000, 'Rent', 'rent')],
    });

    const result = detectBounceRisk({ forecast, today: '2027-01-02' });

    expect(result.risks).toHaveLength(1);
    expect(result.mostUrgent?.name).toBe('Rent');
    expect(result.mostUrgent?.kind).toBe('rent');
    expect(result.mostUrgent?.dueDate).toBe('2027-01-05');
    expect(result.mostUrgent?.shortfall).toBe(rupees(15000));
    expect(result.mostUrgent?.daysUntil).toBe(3);
  });

  it('looks exactly three days ahead by default and no further', () => {
    const forecast = forecastWith({
      balance: 1000,
      obligations: [
        obligation('2027-01-05', 25000, 'Rent', 'rent'),
        obligation('2027-01-20', 25000, 'Card', 'credit_card'),
      ],
    });

    const result = detectBounceRisk({ forecast, today: '2027-01-02' });

    // The 20th is a real risk and not this week's problem. Naming it now trains
    // the user to ignore the alert that matters.
    expect(result.risks.map((r) => r.name)).toEqual(['Rent']);
  });

  it('honours a wider warning window when the user asked for one', () => {
    const forecast = forecastWith({
      balance: 1000,
      obligations: [obligation('2027-01-08', 25000, 'Rent', 'rent')],
    });

    expect(detectBounceRisk({ forecast, today: '2027-01-02' }).risks).toHaveLength(0);
    expect(detectBounceRisk({ forecast, today: '2027-01-02', warningDays: 7 }).risks).toHaveLength(
      1
    );
  });

  it('includes a debit due today, because that is when it still matters', () => {
    const forecast = forecastWith({
      balance: 500,
      obligations: [obligation('2027-01-02', 25000, 'Rent', 'rent')],
    });

    const result = detectBounceRisk({ forecast, today: '2027-01-02' });

    expect(result.risks).toHaveLength(1);
    expect(result.risks[0]?.daysUntil).toBe(0);
  });

  it('can exclude today when the caller wants only future risk', () => {
    const forecast = forecastWith({
      balance: 500,
      obligations: [obligation('2027-01-02', 25000, 'Rent', 'rent')],
    });

    const result = detectBounceRisk({ forecast, today: '2027-01-02', includeToday: false });
    expect(result.risks).toHaveLength(0);
  });

  it('reports no risk when every debit in the window is covered', () => {
    const forecast = forecastWith({
      balance: 50000,
      obligations: [obligation('2027-01-05', 25000, 'Rent', 'rent')],
    });

    const result = detectBounceRisk({ forecast, today: '2027-01-02' });

    expect(result.risks).toHaveLength(0);
    expect(result.mostUrgent).toBeNull();
    expect(result.coveredCount).toBe(1);
  });

  it('counts each debit separately so a summary can say "2 of 3"', () => {
    const forecast = forecastWith({
      balance: 4000,
      obligations: [
        obligation('2027-01-03', 5000, 'EMI one'),
        obligation('2027-01-04', 3000, 'EMI two'),
        obligation('2027-01-05', 1000, 'Bill', 'bill'),
      ],
    });

    const result = detectBounceRisk({ forecast, today: '2027-01-02' });

    /**
     * All three fail, and that is correct: 4,000 cannot meet 5,000, so every
     * later debit is paid out of a hole that is already there. Naming one and
     * hiding the other two would let the user fix the first and be surprised by
     * the rest.
     */
    expect(result.atRiskCount).toBe(3);
    expect(result.coveredCount).toBe(0);
  });

  it('separates a confirmed shortfall from one caused only by assumed spending', () => {
    /**
     * 3,000 in the account, a 2,500 debit on the 5th, and 200 a day of assumed
     * spend. The debit itself is covered by the opening balance, so the risk is
     * caused by the spend line, not by the debit being unaffordable.
     */
    const forecast = forecastWith({
      balance: 3000,
      obligations: [obligation('2027-01-05', 2500, 'EMI')],
      dailySpend: 200,
    });

    const result = detectBounceRisk({ forecast, today: '2027-01-02' });
    expect(result.risks[0]?.certainty).toBe('likely');
  });

  it('calls it confirmed when the opening balance is short on its own', () => {
    const forecast = forecastWith({
      balance: 1000,
      obligations: [obligation('2027-01-05', 2500, 'EMI')],
      dailySpend: 200,
    });

    const result = detectBounceRisk({ forecast, today: '2027-01-02' });
    expect(result.risks[0]?.certainty).toBe('confirmed');
  });

  it('reports the whole hole when the account is already negative', () => {
    const forecast = forecastWith({
      balance: 1000,
      obligations: [obligation('2027-01-05', 5000, 'EMI')],
    });

    const result = detectBounceRisk({ forecast, today: '2027-01-02' });

    // The debit is 5,000 and the account is 1,000: 4,000 has to be found, not
    // 5,000. The 1,000 that is there still counts.
    expect(result.risks[0]?.shortfall).toBe(rupees(4000));
  });

  it('sorts by date so the earliest action comes first', () => {
    const forecast = forecastWith({
      balance: 100,
      obligations: [
        obligation('2027-01-05', 1000, 'Later'),
        obligation('2027-01-03', 1000, 'Sooner'),
      ],
    });

    const result = detectBounceRisk({ forecast, today: '2027-01-02' });
    expect(result.risks.map((r) => r.name)).toEqual(['Sooner', 'Later']);
  });
});

describe('tightDebits', () => {
  it('flags a debit that clears with almost nothing left', () => {
    const forecast = forecastWith({
      balance: 25500,
      obligations: [obligation('2027-01-05', 25000, 'Rent', 'rent')],
    });

    const tight = tightDebits({ forecast, today: '2027-01-02' });

    expect(tight).toHaveLength(1);
    expect(tight[0]?.margin).toBe(rupees(500));
  });

  it('does not flag a debit with comfortable headroom', () => {
    const forecast = forecastWith({
      balance: 50000,
      obligations: [obligation('2027-01-05', 25000, 'Rent', 'rent')],
    });

    expect(tightDebits({ forecast, today: '2027-01-02' })).toHaveLength(0);
  });

  it('scales the threshold to the size of the debit', () => {
    // 10% of 700 is 70, so a 60 rupee margin on a bill is tight.
    const forecast = forecastWith({
      balance: 760,
      obligations: [obligation('2027-01-05', 700, 'Electricity', 'bill')],
    });

    expect(tightDebits({ forecast, today: '2027-01-02' })).toHaveLength(1);
  });

  it('does not report a debit that has already failed as merely tight', () => {
    const forecast = forecastWith({
      balance: 100,
      obligations: [obligation('2027-01-05', 700, 'Electricity', 'bill')],
    });

    expect(tightDebits({ forecast, today: '2027-01-02' })).toHaveLength(0);
  });
});

describe('fundingNeeded', () => {
  it('is zero with no risks', () => {
    expect(fundingNeeded([])).toBe(0);
  });

  it('is the single shortfall for one debit', () => {
    const forecast = forecastWith({
      balance: 1000,
      obligations: [obligation('2027-01-05', 4000, 'EMI')],
    });
    const result = detectBounceRisk({ forecast, today: '2027-01-02' });

    expect(fundingNeeded(result.risks)).toBe(rupees(3000));
  });

  it('adds debits that fall on the same day instead of double counting the hole', () => {
    const forecast = forecastWith({
      balance: 1000,
      obligations: [
        obligation('2027-01-05', 4000, 'EMI one'),
        obligation('2027-01-05', 2000, 'EMI two'),
      ],
    });
    const result = detectBounceRisk({ forecast, today: '2027-01-02' });

    // 6,000 due, 1,000 available: 5,000 to find, not 3,000 + 1,000.
    expect(fundingNeeded(result.risks)).toBe(rupees(5000));
  });

  it('takes the deepest deficit, not the sum, when the days differ', () => {
    const forecast = forecastWith({
      balance: 1000,
      obligations: [
        obligation('2027-01-03', 4000, 'EMI one'),
        obligation('2027-01-05', 2000, 'EMI two'),
      ],
    });
    const result = detectBounceRisk({ forecast, today: '2027-01-02' });

    /**
     * Day three is 3,000 short and day five is 5,000 short in cumulative terms,
     * so the user needs 5,000 in the account. The number is what has to be
     * transferred, which is the deepest point, not the sum of two deficits.
     */
    expect(fundingNeeded(result.risks)).toBe(rupees(5000));
  });
});
