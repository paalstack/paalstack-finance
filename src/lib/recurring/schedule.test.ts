// @vitest-environment node

import { describe, expect, it } from 'vitest';

import { advancedRunDate, duePeriods, nextRunDate } from './schedule';

/**
 * The arithmetic that decides when money moves.
 *
 * These are pure, so they are tested without a database. The cases that matter
 * are the calendar edges, because those are the ones that fail silently: a
 * monthly bill on the 31st, a leap day, a schedule that was never advanced
 * because the cron did not run.
 */

describe('nextRunDate', () => {
  it('steps one day, week and fortnight', () => {
    expect(nextRunDate('2026-12-31', 'daily')).toBe('2027-01-01');
    expect(nextRunDate('2026-12-28', 'weekly')).toBe('2027-01-04');
    expect(nextRunDate('2026-12-28', 'biweekly')).toBe('2027-01-11');
  });

  it('clamps a month-end bill to the shorter month', () => {
    // 31 January is a real date; 31 February is not. date-fns clamps to the last
    // day of the target month, which is the only sane reading of "monthly".
    expect(nextRunDate('2027-01-31', 'monthly')).toBe('2027-02-28');
  });

  it('handles a leap year', () => {
    expect(nextRunDate('2028-01-31', 'monthly')).toBe('2028-02-29');
  });

  it('steps a year across the leap boundary', () => {
    expect(nextRunDate('2028-02-29', 'yearly')).toBe('2029-02-28');
  });
});

describe('duePeriods', () => {
  const base = { from: '2026-12-01', frequency: 'monthly' as const };

  it('is not due before its next run date', () => {
    expect(duePeriods({ ...base, today: '2026-11-30' })).toEqual([]);
  });

  it('is due on the day itself', () => {
    // A bill due today is paid today. Waiting for tomorrow would make every
    // monthly item post a day late, permanently.
    const runs = duePeriods({ ...base, today: '2026-12-01' });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toEqual({ date: '2026-12-01', period: '2026-12-01' });
  });

  it('catches up every missed period, oldest first', () => {
    const runs = duePeriods({ ...base, today: '2027-02-15' });
    expect(runs.map((r) => r.date)).toEqual(['2026-12-01', '2027-01-01', '2027-02-01']);
  });

  it('stops at the end date', () => {
    const runs = duePeriods({ ...base, today: '2027-06-01', endDate: '2027-01-15' });
    expect(runs.map((r) => r.date)).toEqual(['2026-12-01', '2027-01-01']);
  });

  it('caps a long dormancy instead of posting everything owed', () => {
    // A daily schedule untouched for a year owes 365 periods. Posting them in one
    // request is a worse failure than reporting that the cap was hit.
    const runs = duePeriods({
      from: '2026-01-01',
      frequency: 'daily',
      today: '2027-01-01',
      max: 24,
    });
    expect(runs).toHaveLength(24);
  });
});

describe('advancedRunDate', () => {
  it('returns null when nothing was consumed, so the caller leaves the column alone', () => {
    expect(advancedRunDate({ from: '2026-12-01', frequency: 'monthly', count: 0 })).toBeNull();
  });

  it('advances past every consumed period', () => {
    expect(advancedRunDate({ from: '2026-12-01', frequency: 'monthly', count: 3 })).toBe(
      '2027-03-01'
    );
  });
});
