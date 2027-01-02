import { describe, expect, it } from 'vitest';

import { classifyObligation, nextEmiDate, nonEmpty } from './obligations';

/**
 * The two pure helpers that decide what a debit is and when it lands.
 *
 * `nextEmiDate` carries a regression test for a real defect: a loan whose stated final
 * due date had passed was dropped from the forecast entirely, and the home screen said
 * the month was clear while an 18,500 EMI was still leaving the account.
 */

describe('nextEmiDate', () => {
  it('uses the day of month the loan started on', () => {
    expect(
      nextEmiDate({ today: '2027-01-02', startDate: '2024-01-05', dueDate: '2030-01-05' })
    ).toBe('2027-01-05');
  });

  it('rolls to next month when this month has already passed', () => {
    expect(
      nextEmiDate({ today: '2027-01-20', startDate: '2024-01-05', dueDate: '2030-01-05' })
    ).toBe('2027-02-05');
  });

  it('keeps an active loan with a past due date, which was the defect', () => {
    /**
     * The seeded home loan: 31,80,500 outstanding, 18,500 a month, and a `due_date`
     * of 2026-08-05. Returning null here told the user nothing was scheduled.
     */
    expect(
      nextEmiDate({ today: '2027-01-02', startDate: '2024-01-05', dueDate: '2026-08-05' })
    ).toBe('2027-01-05');
  });

  it('still stops a loan whose future due date is before the next instalment', () => {
    // A loan ending on the 3rd, checked on the 2nd: the 5th is past the end.
    expect(
      nextEmiDate({ today: '2027-01-02', startDate: '2024-01-05', dueDate: '2027-01-03' })
    ).toBeNull();
  });

  it('clamps a 31st mandate in a short month', () => {
    expect(
      nextEmiDate({ today: '2027-02-01', startDate: '2024-01-31', dueDate: '2030-01-31' })
    ).toBe('2027-02-28');
  });

  it('returns null for a start date with no readable day', () => {
    expect(nextEmiDate({ today: '2027-01-02', startDate: '', dueDate: '2030-01-01' })).toBeNull();
  });
});

describe('classifyObligation', () => {
  it('reads a SIP before anything else, because it is an investment outflow', () => {
    expect(classifyObligation({ notes: 'SIP mutual fund' })).toBe('sip');
  });

  it('reads rent', () => {
    expect(classifyObligation({ notes: 'Rent to landlord' })).toBe('rent');
  });

  it('reads a card payment', () => {
    expect(classifyObligation({ notes: 'HDFC credit card bill' })).toBe('credit_card');
  });

  it('reads insurance', () => {
    expect(classifyObligation({ notes: 'LIC premium' })).toBe('insurance');
  });

  it('reads a utility bill', () => {
    expect(classifyObligation({ notes: 'Electricity bill' })).toBe('bill');
  });

  it('reads an EMI', () => {
    expect(classifyObligation({ notes: 'Car loan EMI' })).toBe('emi');
  });

  it('falls back to a card when the account is one', () => {
    expect(classifyObligation({ notes: 'Something', accountType: 'credit_card' })).toBe(
      'credit_card'
    );
  });

  it('falls back to other rather than guessing', () => {
    expect(classifyObligation({ notes: 'Random transfer' })).toBe('other');
    expect(classifyObligation({})).toBe('other');
  });
});

describe('nonEmpty', () => {
  it('trims and returns a real value', () => {
    expect(nonEmpty('  Rent  ')).toBe('Rent');
  });

  it('treats a blank string as missing, which `??` alone would not', () => {
    expect(nonEmpty('   ')).toBeNull();
    expect(nonEmpty('')).toBeNull();
    expect(nonEmpty(null)).toBeNull();
    expect(nonEmpty(undefined)).toBeNull();
  });
});
