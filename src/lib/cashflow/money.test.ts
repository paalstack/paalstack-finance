import { describe, expect, it } from 'vitest';

import {
  add,
  formatMinor,
  fromMinor,
  monthlyInterest,
  percentOf,
  sub,
  sum,
  toMajor,
  toMinor,
} from './money';

/**
 * The property that matters is exactness, so most of these assert on the exact
 * integer rather than on a rounded float. Where a float would be wrong, the
 * test says so by naming the float that would have been produced.
 */

describe('toMinor', () => {
  it('parses the decimal string a numeric column returns', () => {
    expect(toMinor('41999.99')).toBe(4199999);
    expect(toMinor('0.01')).toBe(1);
    expect(toMinor('1000')).toBe(100000);
    expect(toMinor('1000.5')).toBe(100050);
  });

  it('rounds half-up on the third decimal', () => {
    expect(toMinor('1.005')).toBe(101);
    expect(toMinor('1.004')).toBe(100);
    expect(toMinor('0.999')).toBe(100);
  });

  it('handles a negative amount, which a projected balance will be', () => {
    expect(toMinor('-250.75')).toBe(-25075);
    expect(toMinor('-0.01')).toBe(-1);
  });

  it('treats null, undefined and empty as zero rather than NaN', () => {
    expect(toMinor(null)).toBe(0);
    expect(toMinor(undefined)).toBe(0);
    expect(toMinor('')).toBe(0);
  });

  it('rejects something that is not an amount instead of silently returning 0', () => {
    expect(() => toMinor('abc')).toThrow(/Not a decimal amount/);
    expect(() => toMinor('12,000')).toThrow(/Not a decimal amount/);
    expect(() => toMinor('1.2.3')).toThrow(/Not a decimal amount/);
  });

  it('avoids the float sum that makes 0.1 + 0.2 wrong', () => {
    // The float version is 0.30000000000000004, which would fail this.
    expect(add(toMinor('0.1'), toMinor('0.2'))).toBe(30);
    expect(toMajor(add(toMinor('0.1'), toMinor('0.2')))).toBe(0.3);
  });
});

describe('fromMinor', () => {
  it('round-trips a two-decimal amount', () => {
    expect(fromMinor(toMinor('41999.99'))).toBe('41999.99');
    expect(fromMinor(toMinor('0.07'))).toBe('0.07');
    expect(fromMinor(toMinor('1234567.8'))).toBe('1234567.80');
  });

  it('keeps the sign and pads the paise', () => {
    expect(fromMinor(-5)).toBe('-0.05');
    expect(fromMinor(0)).toBe('0.00');
  });

  it('refuses a float, because that is the bug it exists to prevent', () => {
    expect(() => fromMinor(10.5)).toThrow(/integer minor units/);
  });
});

describe('arithmetic', () => {
  it('adds and subtracts exactly', () => {
    expect(add(100, 250, 1)).toBe(351);
    expect(sub(1000, 1)).toBe(999);
    expect(sum([10, 20, 30])).toBe(60);
    expect(sum([])).toBe(0);
  });

  it('refuses a non-integer operand', () => {
    expect(() => add(1, 0.5)).toThrow(/integer minor units/);
    expect(() => sub(10, 2.25)).toThrow(/integer minor units/);
  });

  it('rounds a percentage to the paise', () => {
    expect(percentOf(10000, 10)).toBe(1000);
    expect(percentOf(333, 33)).toBe(110);
  });
});

describe('monthlyInterest', () => {
  it('computes reducing-balance interest at a quoted annual percentage', () => {
    // 10,00,000 rupees at 12% a year is 10,000 rupees a month.
    expect(monthlyInterest(10_00_000_00, 12)).toBe(10_000_00);
    // 50,000 rupees at 18% is 750 rupees a month.
    expect(monthlyInterest(50_000_00, 18)).toBe(750_00);
  });

  it('rounds to the paise rather than carrying a fraction of a paisa', () => {
    const interest = monthlyInterest(1_23_456_78, 13.75);
    expect(Number.isInteger(interest)).toBe(true);
  });

  it('is zero at a zero rate, which a no-cost EMI is', () => {
    expect(monthlyInterest(50_000_00, 0)).toBe(0);
  });
});

describe('formatMinor', () => {
  it('uses Indian digit grouping', () => {
    // 12,34,567 rather than 1,234,567.
    expect(formatMinor(1234567_00).replace(/\u00a0/g, ' ')).toBe('₹12,34,567');
  });

  it('shows the paise only when they exist', () => {
    expect(formatMinor(1000_00)).toContain('1,000');
    expect(formatMinor(1000_00)).not.toContain('.00');
    expect(formatMinor(1000_50)).toContain('.50');
  });

  it('formats a negative balance, which the forecast produces', () => {
    expect(formatMinor(-2500_00)).toContain('-');
  });
});
