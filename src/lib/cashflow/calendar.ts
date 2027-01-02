import { addDays, endOfMonth, format, parseISO, startOfMonth } from 'date-fns';

import { toISODateString } from '@/lib/utils/date';
import { todayInIndia } from '@/lib/utils/today';

import { add, sum, toMinor, type Minor } from './money';
import { classifyObligation, nonEmpty } from './obligations';
import { type Obligation, type ObligationKind } from './types';

/**
 * The obligation calendar: every EMI, card payment, bill, rent and SIP as a dated
 * row, for one month.
 *
 * Built from the same `Obligation` vocabulary the forecast uses, so the calendar
 * and the forecast can never disagree about what is due. That is the whole reason
 * this is a module and not a component: a calendar that lists a debit the forecast
 * does not subtract is worse than no calendar, because it teaches the user to
 * trust a number that is wrong.
 *
 * Recurring rows are expanded forward from `next_run_date` to fill the month, which
 * is what makes a monthly rent appear on the 5th of every month rather than only in
 * the one month its next run happens to fall in. The expansion is bounded by the
 * month, so a daily schedule costs at most 31 rows.
 */

export type CalendarEntry = Obligation & {
  /** Days from today. Negative for a date that has passed. */
  daysUntil: number;
  /** True once the date is behind us, so the UI can grey it out rather than hide it. */
  isPast: boolean;
  /** Set when the row has already posted, so the calendar can show it as done. */
  posted: boolean;
};

export type CalendarMonth = {
  /** `YYYY-MM`, the month being shown. */
  month: string;
  /** `YYYY-MM-DD` of the first and last day shown. */
  from: string;
  to: string;
  entries: CalendarEntry[];
  /** Totals per kind, so a header can say "₹38,500 of EMIs this month". */
  totalsByKind: Record<ObligationKind, Minor>;
  /** Everything due in the month. */
  total: Minor;
  /** Everything due from today onward, which is what still has to be found. */
  remainingTotal: Minor;
  /** True when a schedule expands to more rows than the cap allows. */
  truncated: boolean;
};

const KIND_ORDER: ObligationKind[] = [
  'emi',
  'credit_card',
  'rent',
  'bill',
  'sip',
  'insurance',
  'other',
];

const MAX_ROWS_PER_MONTH = 500;

const nextOccurrence = (from: string, frequency: string): string => {
  const base = parseISO(from);
  switch (frequency) {
    case 'daily':
      return toISODateString(addDays(base, 1));
    case 'weekly':
      return toISODateString(addDays(base, 7));
    case 'biweekly':
      return toISODateString(addDays(base, 14));
    case 'yearly':
      return toISODateString(new Date(base.getFullYear() + 1, base.getMonth(), base.getDate()));
    case 'monthly':
    default: {
      /**
       * Clamped to the last day of the target month. A rent on the 31st must
       * appear on the 30th in April, not vanish or jump to May.
       */
      const targetMonth = base.getMonth() + 1;
      const year = base.getFullYear() + Math.floor(targetMonth / 12);
      const month = targetMonth % 12;
      const lastDay = new Date(year, month + 1, 0).getDate();
      return toISODateString(new Date(year, month, Math.min(base.getDate(), lastDay)));
    }
  }
};

export type RecurringSource = {
  id: string;
  type: 'income' | 'expense' | 'transfer';
  amount: string;
  currency: string;
  notes: string | null;
  frequency: string;
  nextRunDate: string;
  endDate: string | null;
  isActive: boolean;
  autoPost: boolean;
  accountId: string;
  categoryName?: string | null;
  accountType?: string | null;
};

export type LoanSource = {
  id: string;
  lender: string;
  type: string;
  emiAmount: string;
  currency: string;
  startDate: string;
  dueDate: string;
  status: string;
  accountId: string | null;
};

/**
 * Expands the user's rows into one month of dated obligations.
 *
 * `month` is `YYYY-MM`. The window is clamped to the month, so a schedule that
 * runs every day produces 31 rows and not a year of them.
 *
 * A past date is included and marked `isPast` rather than dropped: a user looking
 * at the month wants to see that the EMI already went out. Hiding it makes the
 * calendar look like the month started late.
 */
export const buildCalendarMonth = ({
  month,
  today,
  recurring,
  loans,
  postedRecurringIds = new Set<string>(),
  limit = MAX_ROWS_PER_MONTH,
}: {
  month: string;
  today: string;
  recurring: RecurringSource[];
  loans: LoanSource[];
  /** Recurring ids that already posted a transaction this month. */
  postedRecurringIds?: Set<string>;
  limit?: number;
}): CalendarMonth => {
  const anchor = parseISO(`${month}-01`);
  const from = toISODateString(startOfMonth(anchor));
  const to = toISODateString(endOfMonth(anchor));

  const entries: CalendarEntry[] = [];
  let truncated = false;

  for (const row of recurring) {
    /** An income row is not an obligation; the calendar shows money going out. */
    if (!row.isActive || row.type === 'income') continue;

    let cursor = row.nextRunDate;

    /**
     * A schedule whose next run is after the month has nothing in it. A schedule
     * whose next run is before the month is walked forward, which is how a rent
     * set up two years ago appears in this month's calendar.
     */
    let guard = 0;
    while (cursor < from && guard < 400) {
      cursor = nextOccurrence(cursor, row.frequency);
      guard += 1;
      if (row.endDate && cursor > row.endDate) break;
    }

    while (cursor <= to) {
      if (row.endDate && cursor > row.endDate) break;
      if (entries.length >= limit) {
        truncated = true;
        break;
      }

      const kind = classifyObligation({
        categoryName: row.categoryName,
        notes: row.notes,
        accountType: row.accountType,
      });

      entries.push({
        id: `recurring:${row.id}:${cursor}`,
        kind,
        name: nonEmpty(row.notes) ?? defaultName(kind),
        amount: toMinor(row.amount),
        currency: row.currency,
        dueDate: cursor,
        accountId: row.accountId,
        source: 'recurring',
        sourceId: row.id,
        autoPost: row.autoPost,
        daysUntil: daysBetween(today, cursor),
        isPast: cursor < today,
        posted: postedRecurringIds.has(row.id) && cursor <= today,
      });

      cursor = nextOccurrence(cursor, row.frequency);
    }
  }

  for (const loan of loans) {
    if (loan.status !== 'active') continue;

    /**
     * A loan contributes at most one EMI to a month, on the day its start date
     * established. The loan's own `due_date` is the final repayment date and
     * cannot be used as the monthly date.
     */
    const anchorDay = Number(loan.startDate.slice(8, 10));
    if (!Number.isInteger(anchorDay) || anchorDay < 1) continue;

    const year = Number(month.slice(0, 4));
    const monthNumber = Number(month.slice(5, 7));
    const lastDay = new Date(year, monthNumber, 0).getDate();
    const due = `${month}-${String(Math.min(anchorDay, lastDay)).padStart(2, '0')}`;

    if (due < loan.startDate) continue;

    /**
     * A past `due_date` does not close an active loan.
     *
     * This was wrong, and a real row proved it. The seeded home loan carries
     * `due_date = 2026-08-05` - a number typed once at setup and never revisited - while
     * the loan is still `active` with an 18,500 EMI leaving the account every month.
     * `due > loan.dueDate` dropped every future EMI for it, so the calendar said January
     * was empty while the forecast, reading the same row through a different helper,
     * correctly said 18,500 was due on the 5th.
     *
     * Two surfaces disagreeing about the same debit in one conversation is worse than
     * either being wrong on its own: it is the app contradicting itself about somebody's
     * money. The rule is now the same one `nextEmiDate` uses - a future `due_date` bounds
     * the schedule, a past one does not.
     */
    if (loan.dueDate >= today && due > loan.dueDate) continue;

    entries.push({
      id: `loan:${loan.id}:${due}`,
      kind: loan.type === 'credit_card' ? 'credit_card' : 'emi',
      name: `${loan.lender} ${loan.type === 'credit_card' ? 'card' : 'EMI'}`,
      amount: toMinor(loan.emiAmount),
      currency: loan.currency,
      dueDate: due,
      accountId: loan.accountId,
      source: 'loan',
      sourceId: loan.id,
      autoPost: true,
      daysUntil: daysBetween(today, due),
      isPast: due < today,
      posted: false,
    });
  }

  entries.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.name.localeCompare(b.name));

  const totalsByKind = Object.fromEntries(KIND_ORDER.map((kind) => [kind, 0])) as Record<
    ObligationKind,
    Minor
  >;

  let total = 0;
  let remainingTotal = 0;

  for (const entry of entries) {
    totalsByKind[entry.kind] = add(totalsByKind[entry.kind], entry.amount);
    total = add(total, entry.amount);
    if (!entry.isPast) remainingTotal = add(remainingTotal, entry.amount);
  }

  return {
    month,
    from,
    to,
    entries,
    totalsByKind,
    total,
    remainingTotal,
    truncated,
  };
};

/**
 * Groups entries by their date, for the month grid.
 *
 * A `Map` rather than an object because the keys are dates and iteration order is
 * the display order. Days with nothing due are absent rather than empty arrays, and
 * the component renders the gap.
 */
export const groupByDate = (entries: CalendarEntry[]): Map<string, CalendarEntry[]> => {
  const byDate = new Map<string, CalendarEntry[]>();
  for (const entry of entries) {
    const list = byDate.get(entry.dueDate) ?? [];
    list.push(entry);
    byDate.set(entry.dueDate, list);
  }
  return byDate;
};

/** The next obligation after today, across every source. */
export const nextUpcoming = (entries: CalendarEntry[], today: string): CalendarEntry | null =>
  entries
    .filter((entry) => entry.dueDate >= today)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate))[0] ?? null;

/** Sum of one kind, for the header chips. */
export const totalForKind = (month: CalendarMonth, kind: ObligationKind): Minor =>
  month.totalsByKind[kind] ?? 0;

/** The month label a header shows, e.g. "January 2027". */
export const monthLabel = (month: string): string => {
  const anchor = parseISO(`${month}-01`);
  return format(anchor, 'MMMM yyyy');
};

/** This month as `YYYY-MM`, in the user's own day. */
export const currentMonthKey = (today = todayInIndia()): string => today.slice(0, 7);

/** Shifts a `YYYY-MM` key by a number of months. */
export const shiftMonth = (month: string, delta: number): string => {
  const anchor = parseISO(`${month}-01`);
  const shifted = new Date(anchor.getFullYear(), anchor.getMonth() + delta, 1);
  return `${shifted.getFullYear()}-${String(shifted.getMonth() + 1).padStart(2, '0')}`;
};

const defaultName = (kind: ObligationKind): string => {
  switch (kind) {
    case 'emi':
      return 'EMI';
    case 'credit_card':
      return 'Card payment';
    case 'rent':
      return 'Rent';
    case 'bill':
      return 'Bill';
    case 'sip':
      return 'SIP';
    case 'insurance':
      return 'Insurance';
    default:
      return 'Payment';
  }
};

const daysBetween = (from: string, to: string): number =>
  Math.round((parseISO(to).getTime() - parseISO(from).getTime()) / (24 * 60 * 60 * 1000));

export { KIND_ORDER, sum };
