import { type ObligationKind } from './types';

/**
 * Turning a user's own words into an obligation kind, and a loan's start date into
 * a monthly EMI date.
 *
 * Both live here, away from `inputs.ts`, because both are pure and both are needed
 * by the calendar as well as the forecast. `inputs.ts` reads the database, and a
 * calendar component that imported it would drag Postgres into a client bundle.
 * Keeping these two functions in a module with no imports beyond a type is what
 * makes that impossible rather than merely discouraged.
 */

/**
 * Maps a recurring row's category or notes to an obligation kind.
 *
 * String matching, which is ugly and is the only signal available. The schema has
 * no `obligation_kind` column and adding one would mean asking every existing user
 * to reclassify rows they already entered. The fallback is `other`, and the
 * calendar groups it under "payments", which is honest.
 *
 * Ordered most specific first: "SIP" inside a note wins over "bill" in the
 * category name, because a SIP is an investment outflow and the copy differs. A
 * credit card account wins over a generic bill, because a card payment is the one
 * that costs interest from day one.
 */
export const classifyObligation = ({
  categoryName,
  notes,
  accountType,
}: {
  categoryName?: string | null;
  notes?: string | null;
  accountType?: string | null;
}): ObligationKind => {
  const haystack = `${categoryName ?? ''} ${notes ?? ''}`.toLowerCase();

  if (/\bsip\b|mutual fund|\bmf\b|systematic/.test(haystack)) return 'sip';
  if (/insurance|lic|premium/.test(haystack)) return 'insurance';
  if (/rent|landlord|maintenance/.test(haystack)) return 'rent';
  if (/credit card|card payment|card bill/.test(haystack)) return 'credit_card';
  if (/\bemi\b|loan|instal?lment/.test(haystack)) return 'emi';
  if (accountType === 'credit_card') return 'credit_card';
  if (/bill|electric|water|gas|broadband|internet|mobile|recharge|dth/.test(haystack))
    return 'bill';

  return 'other';
};

/**
 * The next EMI date for a loan.
 *
 * `loans.due_date` is the final repayment date, not the next instalment, so it
 * cannot be used directly: a five-year-old loan would have its EMI fall on a date
 * in the past and the forecast would ignore a debit that is about to happen. The
 * day of the month comes from the loan's start date, which is when the lender set
 * the mandate, and the next occurrence is rolled forward from today.
 *
 * Clamps to the last day of the month, so a mandate on the 31st fires on the 28th
 * in February rather than slipping into March.
 *
 * A loan whose final due date has already passed still has an EMI if it is still
 * active.
 *
 * This was wrong in the first version, and a real row caught it. The seeded home loan
 * carries an outstanding balance of 31,80,500 and an 18,500 monthly EMI, and its
 * `due_date` is 2026-08-05 - in the past. Returning null for that row made the
 * forecast report "no debits scheduled" while 18,500 was leaving the account every
 * month, which is the precise failure this product exists to prevent: the guardian
 * said the month was clear when it was not.
 *
 * `due_date` is a number the user typed once and never revisits. A loan that is still
 * marked `active` is the stronger signal, so a past due date no longer suppresses the
 * EMI. It only bounds the schedule when it is in the future.
 */
export const nextEmiDate = ({
  today,
  startDate,
  dueDate,
}: {
  today: string;
  startDate: string;
  dueDate: string;
}): string | null => {
  const dayOfMonth = Number(startDate.slice(8, 10));
  if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1) return null;

  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));

  const clamp = (y: number, m: number): string => {
    /** `m` is 1-based here, so `new Date(y, m, 0)` is the last day of month `m`. */
    const lastDay = new Date(y, m, 0).getDate();
    const day = Math.min(dayOfMonth, lastDay);
    return `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  };

  const thisMonth = clamp(year, month);
  const candidate = thisMonth >= today ? thisMonth : clamp(year, month + 1);

  /** A due date in the future still bounds the schedule; one in the past does not. */
  return dueDate >= today && candidate > dueDate ? null : candidate;
};

/**
 * A trimmed string, or null when there is nothing left.
 *
 * Exists because `a || b` is the wrong operator for a label and `a ?? b` is also
 * wrong: a note of `"   "` is not null, so `??` would keep the blank and the row
 * would render with no name. Both mistakes are easy to make at three call sites, so
 * the intent is named here once.
 */
export const nonEmpty = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim();
  /** The empty string is the only falsy string, so `??` is exact here. */
  return trimmed === '' ? null : (trimmed ?? null);
};
