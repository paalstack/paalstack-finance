import { addDays, addMonths, addWeeks, addYears } from 'date-fns';

import { toISODateString } from '@/lib/utils/date';
import { type RecurringFrequencyValue } from '@/lib/validations/recurring-transaction';

/**
 * Date arithmetic for a recurring schedule.
 *
 * Lives here rather than inside the Server Action that creates a recurring row
 * because two callers now need it: the action (to set the first `next_run_date`)
 * and the scheduled runner (to advance it after posting). Two copies of a
 * monthly-advance rule is how a 31st-of-the-month bill silently becomes the 28th.
 *
 * Everything is a `YYYY-MM-DD` string, never a `Date`, because that is the column
 * type and because a `Date` drags a timezone into a value that has none. A bill
 * due on the 5th is due on the 5th in the user's own day.
 */

/** One step forward from `from`, in the given frequency. */
export const nextRunDate = (from: string, frequency: RecurringFrequencyValue): string => {
  const base = new Date(from);

  switch (frequency) {
    case 'daily':
      return toISODateString(addDays(base, 1));
    case 'weekly':
      return toISODateString(addWeeks(base, 1));
    case 'biweekly':
      return toISODateString(addWeeks(base, 2));
    case 'monthly':
      return toISODateString(addMonths(base, 1));
    case 'yearly':
      return toISODateString(addYears(base, 1));
  }
};

/**
 * How many periods a schedule is behind, capped.
 *
 * A cron that did not run for a week leaves a daily item seven periods behind.
 * Posting one and leaving six owed is the wrong answer: the ledger would show a
 * week of missing expenses until somebody noticed. So the runner catches up.
 *
 * The cap is what keeps a schedule that was misconfigured, or an account dormant
 * for a year, from posting thousands of rows in one request. When the cap is
 * reached the runner reports it, and the remaining periods stay owed rather than
 * being silently dropped.
 */
export const MAX_CATCH_UP_PERIODS = 24;

export type DueRun = {
  /** The date the transaction is recorded on, not the date it is posted. */
  date: string;
  /** The `next_run_date` this run is consuming. */
  period: string;
};

/**
 * The periods that are owed as of `today`, oldest first.
 *
 * A period is owed when its `next_run_date` has arrived, meaning it is on or
 * before today. Today counts: a bill due today is paid today, and waiting for
 * tomorrow would mean every monthly item posts a day late forever.
 */
export const duePeriods = ({
  from,
  frequency,
  today,
  endDate,
  max = MAX_CATCH_UP_PERIODS,
}: {
  /** The current `next_run_date`. */
  from: string;
  frequency: RecurringFrequencyValue;
  /** Today, `YYYY-MM-DD`, in the user's own day. */
  today: string;
  /** The schedule stops after this date, inclusive. */
  endDate?: string | null;
  max?: number;
}): DueRun[] => {
  const runs: DueRun[] = [];
  let period = from;

  while (period <= today && runs.length < max) {
    if (endDate && period > endDate) break;
    runs.push({ date: period, period });
    period = nextRunDate(period, frequency);
  }

  return runs;
};

/**
 * The `next_run_date` to store after consuming `count` periods, or the last one
 * still owed when the cap stopped the run short.
 *
 * Returns `null` when nothing is due, so the caller leaves the column alone
 * instead of writing a value it computed from a no-op.
 */
export const advancedRunDate = ({
  from,
  frequency,
  count,
}: {
  from: string;
  frequency: RecurringFrequencyValue;
  count: number;
}): string | null => {
  if (count <= 0) return null;

  let period = from;
  for (let i = 0; i < count; i += 1) period = nextRunDate(period, frequency);
  return period;
};
