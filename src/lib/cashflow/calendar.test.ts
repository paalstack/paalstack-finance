import { describe, expect, it } from 'vitest';

import {
  buildCalendarMonth,
  currentMonthKey,
  groupByDate,
  monthLabel,
  nextUpcoming,
  shiftMonth,
  totalForKind,
  type LoanSource,
  type RecurringSource,
} from './calendar';
import { toMinor } from './money';
import { nextEmiDate } from './obligations';

type Minor = number;

const rupees = (value: number): Minor => toMinor(value);

const recurring = (overrides: Partial<RecurringSource> = {}): RecurringSource => ({
  id: 'rec-1',
  type: 'expense',
  amount: '25000.00',
  currency: 'INR',
  notes: 'Rent',
  frequency: 'monthly',
  nextRunDate: '2027-01-05',
  endDate: null,
  isActive: true,
  autoPost: true,
  accountId: 'acct-1',
  categoryName: null,
  accountType: 'checking',
  ...overrides,
});

const loan = (overrides: Partial<LoanSource> = {}): LoanSource => ({
  id: 'loan-1',
  lender: 'HDFC',
  type: 'personal',
  emiAmount: '12500.00',
  currency: 'INR',
  startDate: '2025-03-10',
  dueDate: '2030-03-10',
  status: 'active',
  accountId: 'acct-1',
  ...overrides,
});

const build = (overrides: Partial<Parameters<typeof buildCalendarMonth>[0]> = {}) =>
  buildCalendarMonth({
    month: '2027-01',
    today: '2027-01-02',
    recurring: [recurring()],
    loans: [loan()],
    ...overrides,
  });

describe('buildCalendarMonth', () => {
  it('lists the rent and the EMI for the month', () => {
    const calendar = build();

    expect(calendar.entries).toHaveLength(2);
    expect(calendar.entries.map((e) => e.name)).toEqual(['Rent', 'HDFC EMI']);
    expect(calendar.total).toBe(rupees(37500));
  });

  it('puts the EMI on the day of month its start date established', () => {
    const calendar = build();
    const emi = calendar.entries.find((e) => e.source === 'loan');
    expect(emi?.dueDate).toBe('2027-01-10');
  });

  it('expands a monthly schedule into the month it belongs to', () => {
    const calendar = build({
      recurring: [recurring({ nextRunDate: '2026-06-05' })],
      loans: [],
    });

    // A rent set up in June still lands on the 5th of January.
    expect(calendar.entries).toHaveLength(1);
    expect(calendar.entries[0]?.dueDate).toBe('2027-01-05');
  });

  it('expands a daily schedule to one row per day and no more', () => {
    const calendar = build({
      recurring: [recurring({ frequency: 'daily', amount: '100.00', nextRunDate: '2027-01-01' })],
      loans: [],
    });

    expect(calendar.entries).toHaveLength(31);
    expect(calendar.entries[0]?.dueDate).toBe('2027-01-01');
    expect(calendar.entries.at(-1)?.dueDate).toBe('2027-01-31');
  });

  it('stops a schedule at its end date', () => {
    const calendar = build({
      recurring: [
        recurring({ frequency: 'weekly', nextRunDate: '2027-01-01', endDate: '2027-01-15' }),
      ],
      loans: [],
    });

    expect(calendar.entries.map((e) => e.dueDate)).toEqual([
      '2027-01-01',
      '2027-01-08',
      '2027-01-15',
    ]);
  });

  it('clamps a 31st schedule to the last day of a short month', () => {
    const calendar = buildCalendarMonth({
      month: '2027-02',
      today: '2027-02-01',
      recurring: [recurring({ nextRunDate: '2027-01-31' })],
      loans: [],
    });

    expect(calendar.entries[0]?.dueDate).toBe('2027-02-28');
  });

  it('leaves income out, because the calendar is what leaves the account', () => {
    const calendar = build({
      recurring: [recurring({ type: 'income', notes: 'Salary' })],
      loans: [],
    });

    expect(calendar.entries).toHaveLength(0);
  });

  it('leaves an inactive schedule out', () => {
    const calendar = build({ recurring: [recurring({ isActive: false })], loans: [] });
    expect(calendar.entries).toHaveLength(0);
  });

  it('leaves a closed loan out', () => {
    const calendar = build({ recurring: [], loans: [loan({ status: 'closed' })] });
    expect(calendar.entries).toHaveLength(0);
  });

  it('marks a date behind today as past, and keeps it visible', () => {
    const calendar = build({ recurring: [recurring({ nextRunDate: '2027-01-01' })], loans: [] });

    expect(calendar.entries[0]?.isPast).toBe(true);
    // Still listed: a calendar that hides the EMI that already went out looks
    // like the month started late.
    expect(calendar.entries).toHaveLength(1);
  });

  it('totals what is still to come separately from the whole month', () => {
    const calendar = build({ recurring: [recurring({ nextRunDate: '2027-01-01' })] });

    expect(calendar.total).toBe(rupees(37500));
    // The rent on the 1st has gone; the EMI on the 10th has not.
    expect(calendar.remainingTotal).toBe(rupees(12500));
  });

  it('totals by kind for the header chips', () => {
    const calendar = build({
      recurring: [
        recurring({ id: 'a', notes: 'Rent', nextRunDate: '2027-01-05' }),
        recurring({
          id: 'b',
          notes: 'Electricity bill',
          nextRunDate: '2027-01-08',
          amount: '1800.00',
        }),
        recurring({ id: 'c', notes: 'SIP', nextRunDate: '2027-01-12', amount: '5000.00' }),
      ],
    });

    expect(totalForKind(calendar, 'rent')).toBe(rupees(25000));
    expect(totalForKind(calendar, 'bill')).toBe(rupees(1800));
    expect(totalForKind(calendar, 'sip')).toBe(rupees(5000));
    expect(totalForKind(calendar, 'emi')).toBe(rupees(12500));
  });

  it('classifies a row by its notes when there is no category', () => {
    const calendar = build({
      recurring: [
        recurring({ notes: 'LIC premium', amount: '12000.00' }),
        recurring({ id: 'b', notes: 'HDFC credit card bill', amount: '8000.00' }),
      ],
      loans: [],
    });

    // Sorted by date, so the card bill on the 5th comes before the LIC on the 5th
    // only by name. Both are on the default run date, so assert the set.
    expect(calendar.entries.map((e) => e.kind).sort()).toEqual(['credit_card', 'insurance']);
  });

  it('names an unnamed row by its kind rather than leaving it blank', () => {
    const calendar = build({
      recurring: [recurring({ notes: null, categoryName: 'Rent' })],
      loans: [],
    });
    expect(calendar.entries[0]?.name).toBe('Rent');

    // With no signal at all the row is still named, not blank.
    const unlabelled = build({ recurring: [recurring({ notes: null })], loans: [] });
    expect(unlabelled.entries[0]?.name).toBe('Payment');
  });

  it('reports truncation instead of silently dropping rows', () => {
    const calendar = buildCalendarMonth({
      month: '2027-01',
      today: '2027-01-02',
      recurring: [recurring({ frequency: 'daily', nextRunDate: '2027-01-01' })],
      loans: [],
      limit: 10,
    });

    expect(calendar.truncated).toBe(true);
    expect(calendar.entries).toHaveLength(10);
  });

  it('keeps an active loan whose final due date is behind us, which was the bug', () => {
    /**
     * This test asserted the opposite and was wrong. A `due_date` in the past is a
     * number the user typed once at setup and never revisited; an `active` loan with an
     * EMI is the stronger signal. Dropping the row made the calendar report an empty
     * month while the forecast reported the EMI, so the app contradicted itself about
     * one debit. See the regression block at the end of this file.
     */
    const calendar = build({
      recurring: [],
      loans: [loan({ dueDate: '2026-12-10' })],
    });

    expect(calendar.entries).toHaveLength(1);
    expect(calendar.entries[0]?.kind).toBe('emi');
  });

  it('does not show an EMI before the loan started', () => {
    const calendar = buildCalendarMonth({
      month: '2027-01',
      today: '2027-01-02',
      recurring: [],
      loans: [loan({ startDate: '2027-02-10' })],
    });

    expect(calendar.entries).toHaveLength(0);
  });

  it('sorts every entry by date', () => {
    const calendar = build({
      recurring: [
        recurring({ id: 'late', notes: 'Late bill', nextRunDate: '2027-01-25', amount: '500.00' }),
        recurring({
          id: 'early',
          notes: 'Early bill',
          nextRunDate: '2027-01-03',
          amount: '500.00',
        }),
      ],
    });

    const dates = calendar.entries.map((e) => e.dueDate);
    expect(dates).toEqual([...dates].sort());
  });
});

describe('groupByDate', () => {
  it('groups entries under their day', () => {
    const calendar = build({
      recurring: [
        recurring({ id: 'a', notes: 'Rent', nextRunDate: '2027-01-10' }),
        recurring({ id: 'b', notes: 'SIP', nextRunDate: '2027-01-10', amount: '5000.00' }),
      ],
    });

    const grouped = groupByDate(calendar.entries);
    expect(grouped.get('2027-01-10')).toHaveLength(3);
    expect(grouped.get('2027-01-05')).toBeUndefined();
  });
});

describe('nextUpcoming', () => {
  it('finds the next entry after today', () => {
    const calendar = build({ recurring: [recurring({ nextRunDate: '2027-01-20' })] });
    expect(nextUpcoming(calendar.entries, '2027-01-02')?.dueDate).toBe('2027-01-10');
  });

  it('returns null when the month is over', () => {
    const calendar = build({ recurring: [], loans: [] });
    expect(nextUpcoming(calendar.entries, '2027-01-02')).toBeNull();
  });
});

describe('month helpers', () => {
  it('formats the month for a header', () => {
    expect(monthLabel('2027-01')).toBe('January 2027');
  });

  it('derives the current month key from a date', () => {
    expect(currentMonthKey('2027-01-02')).toBe('2027-01');
  });

  it('shifts across a year boundary in both directions', () => {
    expect(shiftMonth('2027-01', -1)).toBe('2026-12');
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    expect(shiftMonth('2027-06', 6)).toBe('2027-12');
  });
});

/**
 * Regression: a loan whose stated final due date has passed.
 *
 * The seeded home loan is `active` with an 18,500 EMI and a `due_date` of 2026-08-05.
 * `due > loan.dueDate` dropped every future EMI for it, so the calendar reported an
 * empty month while the forecast - reading the same row through `nextEmiDate` -
 * correctly reported 18,500 due on the 5th. The app contradicting itself about one
 * debit is the worst version of this bug, because whichever number the user reads first
 * is the one they will act on.
 *
 * The rule is the same one the forecast already uses: a future due date bounds the
 * schedule, a past one does not, because `active` is the stronger signal and `due_date`
 * is a number typed once at setup and never revisited.
 */
describe('a loan past its stated due date', () => {
  const overdueLoan = {
    id: 'loan-1',
    lender: 'HDFC Bank',
    type: 'home' as const,
    status: 'active' as const,
    emiAmount: '18500.00',
    currency: 'INR',
    startDate: '2024-01-05',
    dueDate: '2026-08-05',
    accountId: 'acct-1',
  };

  it('still appears in a month after that date, because the loan is active', () => {
    const calendar = buildCalendarMonth({
      month: '2027-01',
      today: '2027-01-02',
      recurring: [],
      loans: [overdueLoan],
    });

    expect(calendar.entries).toHaveLength(1);
    expect(calendar.entries[0]?.dueDate).toBe('2027-01-05');
    expect(calendar.entries[0]?.amount).toBe(1850000);
  });

  it('agrees with the forecast about the same debit', () => {
    /**
     * The two surfaces have to name the same date and the same amount. Asserting them
     * against each other is the point: the bug was not that either was unreadable, it
     * was that they disagreed.
     */
    const calendar = buildCalendarMonth({
      month: '2027-01',
      today: '2027-01-02',
      recurring: [],
      loans: [overdueLoan],
    });

    expect(
      nextEmiDate({ today: '2027-01-02', startDate: '2024-01-05', dueDate: '2026-08-05' })
    ).toBe(calendar.entries[0]?.dueDate);
  });

  it('still stops a loan whose future due date precedes the instalment', () => {
    const calendar = buildCalendarMonth({
      month: '2027-01',
      today: '2027-01-02',
      recurring: [],
      loans: [{ ...overdueLoan, dueDate: '2027-01-03' }],
    });

    // The 5th is past the loan's real end on the 3rd, so nothing is due.
    expect(calendar.entries).toHaveLength(0);
  });
});
