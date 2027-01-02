import { describe, expect, it } from 'vitest';

import { cashflowSettingsSchema, updateCashflowSettingsSchema } from './cashflow';

/**
 * The settings bounds are product decisions, so each one is asserted with the
 * consequence rather than the number. A test that only checks `max: 14` passes when
 * somebody changes it to 40 and the warning becomes noise.
 */

describe('cashflowSettingsSchema', () => {
  it('accepts a complete, sensible payload', () => {
    const parsed = cashflowSettingsSchema.safeParse({
      safetyBuffer: 5000,
      lowBalanceThreshold: 2000,
      salaryDay: 1,
      forecastHorizonDays: 45,
      bounceWarningDays: 3,
      notifyInApp: true,
      notifyEmail: false,
      notifyPush: false,
      weeklyVerdictEnabled: true,
      verdictLanguage: 'ta',
    });

    expect(parsed.success).toBe(true);
  });

  it('accepts an empty object, because every field is optional on a patch', () => {
    expect(cashflowSettingsSchema.safeParse({}).success).toBe(true);
  });

  it('refuses a negative safety buffer', () => {
    expect(cashflowSettingsSchema.safeParse({ safetyBuffer: -1 })).toMatchObject({
      success: false,
      error: {
        issues: expect.arrayContaining([
          expect.objectContaining({ message: expect.stringContaining('cannot be negative') }),
        ]),
      },
    });
  });

  it('refuses a buffer with more than two decimal places', () => {
    expect(cashflowSettingsSchema.safeParse({ safetyBuffer: 100.001 }).success).toBe(false);
  });

  it('accepts a salary day of 31 and rejects 0 and 32', () => {
    expect(cashflowSettingsSchema.safeParse({ salaryDay: 31 }).success).toBe(true);
    expect(cashflowSettingsSchema.safeParse({ salaryDay: 0 }).success).toBe(false);
    expect(cashflowSettingsSchema.safeParse({ salaryDay: 32 }).success).toBe(false);
  });

  it('accepts a null salary day, which means the user has not said', () => {
    expect(cashflowSettingsSchema.safeParse({ salaryDay: null }).success).toBe(true);
  });

  it('refuses a fractional salary day', () => {
    expect(cashflowSettingsSchema.safeParse({ salaryDay: 1.5 }).success).toBe(false);
  });

  it('caps the forecast at a year, because beyond that it is a guess', () => {
    expect(cashflowSettingsSchema.safeParse({ forecastHorizonDays: 365 }).success).toBe(true);
    expect(cashflowSettingsSchema.safeParse({ forecastHorizonDays: 366 }).success).toBe(false);
  });

  it('refuses a forecast shorter than a week', () => {
    expect(cashflowSettingsSchema.safeParse({ forecastHorizonDays: 6 }).success).toBe(false);
    expect(cashflowSettingsSchema.safeParse({ forecastHorizonDays: 7 }).success).toBe(true);
  });

  it('caps the warning window at two weeks', () => {
    expect(cashflowSettingsSchema.safeParse({ bounceWarningDays: 14 }).success).toBe(true);
    expect(cashflowSettingsSchema.safeParse({ bounceWarningDays: 15 }).success).toBe(false);
  });

  it('allows a zero warning window, which means warn only on the day', () => {
    expect(cashflowSettingsSchema.safeParse({ bounceWarningDays: 0 }).success).toBe(true);
  });

  it('only accepts the two languages the app speaks', () => {
    expect(cashflowSettingsSchema.safeParse({ verdictLanguage: 'en' }).success).toBe(true);
    expect(cashflowSettingsSchema.safeParse({ verdictLanguage: 'ta' }).success).toBe(true);
    expect(cashflowSettingsSchema.safeParse({ verdictLanguage: 'hi' }).success).toBe(false);
  });

  it('coerces a numeric string, which is what a form submits', () => {
    expect(cashflowSettingsSchema.safeParse({ safetyBuffer: '1500.50' })).toMatchObject({
      success: true,
      data: { safetyBuffer: 1500.5 },
    });
  });
});

describe('updateCashflowSettingsSchema', () => {
  it('refuses an empty patch, so a save that saved nothing is not a success', () => {
    expect(updateCashflowSettingsSchema.safeParse({})).toMatchObject({
      success: false,
      error: {
        issues: expect.arrayContaining([
          expect.objectContaining({ message: expect.stringContaining('at least one setting') }),
        ]),
      },
    });
  });

  it('accepts one field', () => {
    expect(updateCashflowSettingsSchema.safeParse({ salaryDay: 5 }).success).toBe(true);
  });

  it('still applies the bounds it inherits', () => {
    expect(updateCashflowSettingsSchema.safeParse({ salaryDay: 40 }).success).toBe(false);
  });
});
