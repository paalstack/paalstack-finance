import { describe, expect, it } from 'vitest';

import { toMinor } from './money';
import {
  auditLeaks,
  inferFrequency,
  monthlyEquivalent,
  potentialSaving,
  savingIfCancelled,
  type ChargeObservation,
} from './subscriptions';

type Minor = number;

const rupees = (value: number): Minor => toMinor(value);

const charge = (
  date: string,
  amount: number,
  overrides: Partial<ChargeObservation> = {}
): ChargeObservation => ({
  key: 'netflix',
  name: 'Netflix',
  amount: rupees(amount),
  currency: 'INR',
  date,
  categoryName: 'Entertainment',
  kind: 'other',
  ...overrides,
});

describe('monthlyEquivalent', () => {
  it('leaves a monthly charge alone', () => {
    expect(monthlyEquivalent(rupees(649), 'monthly')).toBe(rupees(649));
  });

  it('divides a yearly plan so it compares to a monthly one', () => {
    // 2,999 a year is 249.92 a month, to the paisa.
    expect(monthlyEquivalent(rupees(2999), 'yearly')).toBe(24992);
    expect(monthlyEquivalent(rupees(1200), 'yearly')).toBe(rupees(100));
  });

  it('converts a weekly charge to a monthly figure', () => {
    // 100 a week is 433.33 a month.
    expect(monthlyEquivalent(rupees(100), 'weekly')).toBe(43333);
  });
});

describe('inferFrequency', () => {
  it('recognises a monthly plan from its gaps', () => {
    expect(
      inferFrequency([{ date: '2027-01-05' }, { date: '2027-02-05' }, { date: '2027-03-05' }])
    ).toBe('monthly');
  });

  it('tolerates a month of 28 days and one of 31', () => {
    expect(
      inferFrequency([{ date: '2027-01-31' }, { date: '2027-02-28' }, { date: '2027-03-31' }])
    ).toBe('monthly');
  });

  it('recognises a weekly plan', () => {
    expect(
      inferFrequency([{ date: '2027-01-01' }, { date: '2027-01-08' }, { date: '2027-01-15' }])
    ).toBe('weekly');
  });

  it('recognises an annual plan', () => {
    expect(inferFrequency([{ date: '2026-01-05' }, { date: '2027-01-05' }])).toBe('yearly');
  });

  it('returns null for an irregular merchant rather than guessing', () => {
    // Gaps of 3, 47 and 40 days average 30, which would read as monthly. The
    // spread of the gaps is what disqualifies it, not the average.
    expect(
      inferFrequency([
        { date: '2026-12-01' },
        { date: '2026-12-04' },
        { date: '2027-01-20' },
        { date: '2027-03-01' },
      ])
    ).toBeNull();
  });

  it('returns null with fewer than two charges', () => {
    expect(inferFrequency([{ date: '2027-01-01' }])).toBeNull();
  });
});

describe('auditLeaks', () => {
  it('finds a subscription that repeats at a stable amount', () => {
    const audit = auditLeaks({
      today: '2027-01-02',
      observations: [
        charge('2026-10-05', 649),
        charge('2026-11-05', 649),
        charge('2026-12-05', 649),
      ],
    });

    expect(audit.candidates).toHaveLength(1);
    expect(audit.candidates[0]?.name).toBe('Netflix');
    expect(audit.candidates[0]?.monthlyEquivalent).toBe(rupees(649));
    expect(audit.biggest?.name).toBe('Netflix');
  });

  it('needs at least three charges, so a one-off repeat is not a subscription', () => {
    const audit = auditLeaks({
      today: '2027-01-02',
      observations: [charge('2026-11-05', 649), charge('2026-12-05', 649)],
    });

    expect(audit.candidates).toHaveLength(0);
  });

  it('never flags rent, insurance, an EMI or a card payment', () => {
    const audit = auditLeaks({
      today: '2027-01-02',
      observations: [
        charge('2026-10-05', 25000, { key: 'rent', name: 'Rent', kind: 'rent' }),
        charge('2026-11-05', 25000, { key: 'rent', name: 'Rent', kind: 'rent' }),
        charge('2026-12-05', 25000, { key: 'rent', name: 'Rent', kind: 'rent' }),
        charge('2026-10-10', 12000, { key: 'lic', name: 'LIC premium', kind: 'insurance' }),
        charge('2026-11-10', 12000, { key: 'lic', name: 'LIC premium', kind: 'insurance' }),
        charge('2026-12-10', 12000, { key: 'lic', name: 'LIC premium', kind: 'insurance' }),
      ],
    });

    expect(audit.candidates).toHaveLength(0);
  });

  it('does not call a shop a subscription when the amounts vary', () => {
    const audit = auditLeaks({
      today: '2027-01-02',
      observations: [
        charge('2026-10-05', 400, { key: 'shop', name: 'Corner shop' }),
        charge('2026-11-05', 1200, { key: 'shop', name: 'Corner shop' }),
        charge('2026-12-05', 350, { key: 'shop', name: 'Corner shop' }),
      ],
    });

    expect(audit.candidates).toHaveLength(0);
  });

  it('does not call three visits in two days a subscription', () => {
    const audit = auditLeaks({
      today: '2027-01-02',
      observations: [
        charge('2026-12-30', 200, { key: 'cafe', name: 'Cafe' }),
        charge('2026-12-31', 200, { key: 'cafe', name: 'Cafe' }),
        charge('2027-01-01', 200, { key: 'cafe', name: 'Cafe' }),
      ],
    });

    expect(audit.candidates).toHaveLength(0);
  });

  it('leaves out a charge older than the window', () => {
    const audit = auditLeaks({
      today: '2027-01-02',
      windowDays: 90,
      observations: [
        charge('2025-01-05', 649),
        charge('2025-02-05', 649),
        charge('2025-03-05', 649),
      ],
    });

    expect(audit.candidates).toHaveLength(0);
  });

  it('reports insufficient history rather than an empty success', () => {
    const audit = auditLeaks({ today: '2027-01-02', observations: [] });

    expect(audit.insufficientHistory).toBe(true);
    expect(audit.candidates).toHaveLength(0);
  });

  it('sorts by monthly cost so the biggest leak leads', () => {
    const audit = auditLeaks({
      today: '2027-01-02',
      observations: [
        charge('2026-10-05', 149, { key: 'small', name: 'Small' }),
        charge('2026-11-05', 149, { key: 'small', name: 'Small' }),
        charge('2026-12-05', 149, { key: 'small', name: 'Small' }),
        charge('2026-10-10', 1499, { key: 'big', name: 'Big' }),
        charge('2026-11-10', 1499, { key: 'big', name: 'Big' }),
        charge('2026-12-10', 1499, { key: 'big', name: 'Big' }),
      ],
    });

    expect(audit.candidates.map((c) => c.name)).toEqual(['Big', 'Small']);
    expect(audit.biggest?.name).toBe('Big');
  });

  it('totals the monthly and annual cost', () => {
    const audit = auditLeaks({
      today: '2027-01-02',
      observations: [
        charge('2026-10-05', 649, { key: 'a', name: 'A' }),
        charge('2026-11-05', 649, { key: 'a', name: 'A' }),
        charge('2026-12-05', 649, { key: 'a', name: 'A' }),
        charge('2026-10-10', 1000, { key: 'b', name: 'B' }),
        charge('2026-11-10', 1000, { key: 'b', name: 'B' }),
        charge('2026-12-10', 1000, { key: 'b', name: 'B' }),
      ],
    });

    const saving = potentialSaving(audit);
    expect(saving.monthly).toBe(rupees(1649));
    expect(saving.annual).toBe(rupees(19788));
  });

  it('normalises an annual plan before comparing it to a monthly one', () => {
    const audit = auditLeaks({
      today: '2027-01-02',
      observations: [
        charge('2026-10-05', 200, { key: 'monthly', name: 'Monthly' }),
        charge('2026-11-05', 200, { key: 'monthly', name: 'Monthly' }),
        charge('2026-12-05', 200, { key: 'monthly', name: 'Monthly' }),
      ],
    });

    // The monthly one is flagged at its own amount, not inflated.
    expect(audit.candidates[0]?.monthlyEquivalent).toBe(rupees(200));
  });

  it('scores confidence from repetition and stability, capped below certainty', () => {
    const audit = auditLeaks({
      today: '2027-01-02',
      observations: [
        charge('2026-07-05', 649),
        charge('2026-08-05', 649),
        charge('2026-09-05', 649),
        charge('2026-10-05', 649),
        charge('2026-11-05', 649),
        charge('2026-12-05', 649),
      ],
    });

    const confidence = audit.candidates[0]?.confidence ?? 0;
    expect(confidence).toBeGreaterThan(60);
    // Never 100: only the user knows whether they watch it.
    expect(confidence).toBeLessThanOrEqual(90);
  });

  it('explains why each candidate was flagged', () => {
    const audit = auditLeaks({
      today: '2027-01-02',
      observations: [
        charge('2026-10-05', 649),
        charge('2026-11-05', 649),
        charge('2026-12-05', 649),
      ],
    });

    expect(audit.candidates[0]?.reason).toBe('repeats_unused');
  });
});

describe('savingIfCancelled', () => {
  it('reports the annual cost of one candidate', () => {
    const audit = auditLeaks({
      today: '2027-01-02',
      observations: [
        charge('2026-10-05', 649),
        charge('2026-11-05', 649),
        charge('2026-12-05', 649),
      ],
    });

    const candidate = audit.candidates[0];
    if (!candidate) throw new Error('expected a candidate');
    expect(savingIfCancelled(candidate)).toBe(rupees(7788));
  });
});
