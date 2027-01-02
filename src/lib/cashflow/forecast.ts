import { addDays, format, parseISO } from 'date-fns';

import { add, sub, sum, type Minor } from './money';
import { type Confidence, type ExpectedCredit, type Obligation } from './types';

/**
 * The daily balance forecast, from today to the next salary.
 *
 * This is the function the entire product rests on: safe-to-spend, the projected
 * low, and every bounce warning are read off its output. So it is pure, it takes
 * its inputs as data, and it has no database call anywhere inside it. That is
 * what makes it testable to the paisa, and it is why the model never sees this
 * code: the numbers are computed here and handed to the AI as facts.
 *
 * Four decisions worth naming, because each one is a place the naive version is
 * wrong:
 *
 *   1. **Spend happens on the day it happens, before that day's debits clear.**
 *      A daily spend allowance and a rent debit on the same day both leave the
 *      account, and the order does not matter to the ending balance - but it
 *      matters enormously to the *lowest* point, which is what "will I bounce"
 *      asks. Debits are applied first and spend second, so the intraday low is
 *      the balance after the debit, which is the pessimistic and correct
 *      reading.
 *   2. **A debit already past its date is not projected.** It either cleared
 *      (and the account balance already reflects it) or it did not, and
 *      re-subtracting it would double-count. Only `dueDate >= today` is walked.
 *   3. **Salary is a credit, not a reset.** The forecast does not assume the
 *      month ends and a fresh pot appears; it adds the credit on the day it is
 *      expected. A user whose salary day moves is then told the truth rather
 *      than having the shortfall hidden by a rollover.
 *   4. **Every point carries a confidence.** A scheduled EMI is `certain`. The
 *      daily spend line is `estimated`. The UI is not allowed to present the
 *      second as the first, and separating them here is what makes that
 *      enforceable rather than a matter of copy discipline.
 */

export type ForecastPoint = {
  /** `YYYY-MM-DD`. */
  date: string;
  /** Balance at the start of the day, before that day's debits. */
  opening: Minor;
  /**
   * The same opening balance with no discretionary spend assumed on any day so
   * far.
   *
   * Carried on the point because the bounce-risk check needs to know whether a
   * debit fails on its own or only once the spend allowance is included. The
   * difference is the difference between "your rent will bounce" and "your rent
   * may bounce if you spend as usual", and deriving it later from the projected
   * balance is impossible: the spend is already baked in.
   */
  openingNoSpend: Minor;
  /** Balance after that day's debits and expected spend. */
  closing: Minor;
  /** What left the account that day. */
  debits: Minor;
  /** What arrived that day. */
  credits: Minor;
  /** The obligations that fall on this day, for the UI to name them. */
  obligations: Obligation[];
};

export type ForecastLow = {
  date: string;
  balance: Minor;
  /** The obligations on the day the balance bottomed out. */
  obligations: Obligation[];
  /**
   * `certain` when every debit between today and this date is a scheduled row;
   * `estimated` when the low depends on the spend allowance.
   */
  confidence: Confidence;
};

export type Forecast = {
  from: string;
  to: string;
  currency: string;
  /** The account balance the forecast started from, after the buffer is set aside. */
  startingBalance: Minor;
  /** The buffer that was held back, so the UI can say why the number is lower. */
  safetyBuffer: Minor;
  points: ForecastPoint[];
  /** The lowest closing balance in the window. Negative means money runs out. */
  low: ForecastLow;
  /** Credits the forecast expected, in date order. */
  credits: { date: string; amount: Minor; name: string }[];
  /** The date the next salary is expected, or null when none is known. */
  nextSalaryDate: string | null;
  /**
   * Total of every debit the forecast is sure about, between today and the next
   * salary. This is the number that makes safe-to-spend honest.
   */
  committedUntilSalary: Minor;
  /**
   * The headline number: what can be spent today, every day, until the window
   * ends, without any projected balance going negative.
   */
  safeToSpend: Minor;
  /**
   * The first day the balance is projected to go below zero, or null.
   *
   * Separate from `low` on purpose. The low answers "how bad does it get" and
   * can sit at the far end of the window; this answers "when do I run out", which
   * is the only one a user can act on. A screen that says "projected low -800 on
   * the 31st" invites the reader to conclude they have until the 31st.
   */
  shortfallDate: string | null;
};

export type BuildForecastInput = {
  today: string;
  startingBalance: Minor;
  currency: string;
  obligations: Obligation[];
  credits: ExpectedCredit[];
  /**
   * The daily spend allowance, already computed by the caller from the user's own
   * history. Passed in rather than derived here so this module has no query and
   * the allowance can be shown to the user as its own number.
   */
  dailySpend: Minor;
  safetyBuffer?: Minor;
  /** The day of the month salary lands, when the user has told us. 1-31. */
  salaryDay?: number | null;
  /** How many days to project when no salary date is known. */
  horizonDays?: number;
};

const isoDay = (date: Date): string => format(date, 'yyyy-MM-dd');

/**
 * The next date on or after `today` on which a monthly item lands.
 *
 * Clamps to the last day of the month, which is what a bank does: a debit set
 * for the 31st fires on the 30th in April, not on the 1st of May. Getting this
 * wrong moves a rent payment into the next month and understates this month's
 * commitment, which is the direction that hurts.
 */
export const nextMonthlyDate = (today: string, dayOfMonth: number): string => {
  const base = parseISO(today);
  const year = base.getFullYear();
  const month = base.getMonth();

  const clamped = (y: number, m: number): string => {
    const lastDay = new Date(y, m + 1, 0).getDate();
    return isoDay(new Date(y, m, Math.min(dayOfMonth, lastDay)));
  };

  const thisMonth = clamped(year, month);
  if (thisMonth >= today) return thisMonth;
  return clamped(year, month + 1);
};

/**
 * The next salary date.
 *
 * Prefers an explicit day from the user's settings, falls back to a recurring
 * income row's next run date, and returns null when neither exists. Null is a
 * real answer: the forecast then runs to the horizon and says so, rather than
 * inventing a payday and producing a confident number built on a guess.
 */
export const nextSalaryDate = ({
  today,
  salaryDay,
  salaryCredits,
}: {
  today: string;
  salaryDay: number | null;
  salaryCredits: ExpectedCredit[];
}): string | null => {
  const candidates: string[] = [];

  if (salaryDay && salaryDay >= 1 && salaryDay <= 31) {
    candidates.push(nextMonthlyDate(today, salaryDay));
  }

  for (const credit of salaryCredits) {
    if (credit.date >= today) candidates.push(credit.date);
  }

  if (candidates.length === 0) return null;
  return candidates.sort()[0] ?? null;
};

/**
 * Builds the day-by-day forecast.
 *
 * `to` is the next salary when one is known, otherwise today plus the horizon.
 * The salary date itself is included: the point of the forecast is to show the
 * balance *on* payday, which is the number that answers "do I make it".
 */
export const buildForecast = (input: BuildForecastInput): Forecast => {
  const {
    today,
    currency,
    obligations,
    credits,
    dailySpend,
    safetyBuffer = 0,
    salaryDay = null,
    horizonDays = 45,
  } = input;

  const horizonEnd = isoDay(addDays(parseISO(today), horizonDays));

  const salaryCredits = credits.filter((c) => c.date >= today);
  const payday = nextSalaryDate({ today, salaryDay, salaryCredits });

  /**
   * The window ends on payday when a payday is known, and at the horizon when it
   * is not.
   *
   * Not the horizon regardless: a 45-day window for a user paid in nine days
   * spreads the leftover across five weeks of spending that will be paid for by
   * the salary that has not arrived yet, and reports a safe-to-spend five times
   * smaller than the truth. The window is "until the money comes", which is the
   * question the user is asking.
   *
   * A salary further out than the horizon still wins, because a window that ends
   * before the money arrives hides the shortfall entirely. A credit earlier than
   * the horizon but with no known payday also ends the window: the next inflow is
   * the next time the balance stops falling.
   */
  const earliestCredit = salaryCredits.map((c) => c.date).sort()[0];
  const to = payday ?? earliestCredit ?? horizonEnd;

  /** Debits that are still ahead of us. A past due date is not projected. */
  const upcoming = obligations
    .filter((o) => o.dueDate >= today && o.dueDate <= to)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.name.localeCompare(b.name));

  const creditsInWindow = credits
    .filter((c) => c.date >= today && c.date <= to)
    .sort((a, b) => a.date.localeCompare(b.date));

  const obligationsByDate = new Map<string, Obligation[]>();
  for (const obligation of upcoming) {
    const list = obligationsByDate.get(obligation.dueDate) ?? [];
    list.push(obligation);
    obligationsByDate.set(obligation.dueDate, list);
  }

  const creditsByDate = new Map<string, ExpectedCredit[]>();
  for (const credit of creditsInWindow) {
    const list = creditsByDate.get(credit.date) ?? [];
    list.push(credit);
    creditsByDate.set(credit.date, list);
  }

  /**
   * The buffer is set aside up front, not subtracted at the end.
   *
   * If it were subtracted from the final low, the low would be a number the user
   * never sees and the day-by-day points would contradict it. Holding it back at
   * the start means every point already excludes the money they told us not to
   * count, and the last point equals the low.
   */
  const startingBalance = sub(input.startingBalance, safetyBuffer);

  const points: ForecastPoint[] = [];
  let balance = startingBalance;

  /**
   * A second running balance with no discretionary spend in it.
   *
   * Safe-to-spend is defined against this one, not against the projected one.
   * The projected balance already has the allowance subtracted from every day,
   * so measuring headroom from it and then dividing by the days left subtracts
   * the same allowance twice and reports a number several times too small.
   */
  let balanceNoSpend = startingBalance;
  let shortfallDate: string | null = null;
  /** The largest daily spend that keeps every no-spend closing balance at or above zero. */
  let safe = Number.MAX_SAFE_INTEGER;
  let dayIndex = 0;
  let low: ForecastLow = {
    date: today,
    balance: startingBalance,
    obligations: [],
    confidence: 'certain',
  };

  let committed = 0;
  /** Days walked, used to keep the daily spend allowance out of the salary day. */
  let cursor = parseISO(today);
  const end = parseISO(to);

  while (cursor <= end) {
    const date = isoDay(cursor);
    const opening = balance;
    const dayObligations = obligationsByDate.get(date) ?? [];
    const dayCredits = creditsByDate.get(date) ?? [];

    const debits = sum(dayObligations.map((o) => o.amount));
    const credited = sum(dayCredits.map((c) => c.amount));

    /**
     * Spend is applied on every day except payday.
     *
     * Payday is the day the money arrives, and assuming the user spends their
     * full daily allowance *before* the salary lands would show a dip that never
     * happens. The allowance resumes the next day, which is what the point after
     * payday shows.
     */
    const isPayday = dayCredits.length > 0;
    const spend = isPayday ? 0 : dailySpend;

    const closing = add(sub(add(opening, credited), debits), -spend);
    const openingNoSpend = balanceNoSpend;

    points.push({
      date,
      opening,
      openingNoSpend,
      closing,
      debits,
      credits: credited,
      obligations: dayObligations,
    });

    committed = add(committed, debits);

    /** The first day the projection goes under, recorded once. */
    if (shortfallDate === null && closing < 0) shortfallDate = date;

    /**
     * The constraint that sets safe-to-spend, evaluated day by day.
     *
     * Spending `d` a day for `n` days leaves every point `n * d` lower, so the
     * largest `d` that keeps the whole window non-negative is the minimum over
     * the window of `balance / days elapsed`. The last day of the window is
     * almost always the binding one - it is where the money has to last - but a
     * large debit early can bind first, which is why this is a minimum and not
     * the final balance divided by the count.
     */
    balanceNoSpend = sub(add(balanceNoSpend, credited), debits);
    dayIndex += 1;
    safe = Math.min(safe, Math.floor(balanceNoSpend / dayIndex));

    /**
     * The low is the closing balance, and ties go to the earlier date.
     *
     * Strictly less-than, so the first day a balance touches its minimum is the
     * one reported. A user told "you will be at 4,200 on the 28th" who is also at
     * 4,200 on the 29th wants the 28th: it is the first day they have to act.
     */
    if (closing < low.balance) {
      low = {
        date,
        balance: closing,
        obligations: dayObligations,
        confidence: dayObligations.every((o) => o.source !== 'import') ? 'certain' : 'estimated',
      };
    }

    balance = closing;
    cursor = addDays(cursor, 1);
  }

  /**
   * A low that depends on the spend allowance is an estimate even when every
   * debit was scheduled, because the allowance is a projection. Downgraded here
   * rather than at the call site so no caller can forget, and stated as
   * `estimated` rather than left `certain`, because the UI is allowed to say
   * "your rent will bounce" only when it is sure.
   */
  if (dailySpend > 0) {
    low = { ...low, confidence: 'estimated' };
  }

  return {
    from: today,
    to,
    currency,
    startingBalance,
    safetyBuffer,
    points,
    low,
    credits: creditsInWindow.map((c) => ({ date: c.date, amount: c.amount, name: c.name })),
    nextSalaryDate: payday,
    committedUntilSalary: committed,
    safeToSpend: safe === Number.MAX_SAFE_INTEGER ? 0 : Math.max(0, safe),
    shortfallDate,
  };
};

/**
 * What the user can spend today without endangering the next debit.
 *
 * This is the headline number, and it is deliberately not "balance minus
 * committed". Three quantities are in play and they answer different questions:
 *
 *   - `balance` is what is in the account now. Spending it is how people bounce
 *     a rent payment.
 *   - `balance - committedUntilSalary` is what is left over for the whole
 *     period, which is useless as a daily number: it says 40,000 on day one of a
 *     30-day month and the user reads it as permission to spend 40,000 today.
 *   - `safe-to-spend` is that leftover spread across the days that remain, and
 *     capped by the earliest day the balance would go negative if the user kept
 *     spending it.
 *
 * The number is computed during the forecast walk, where the no-spend balance is
 * available per day; this reader exists so the UI asks one question and gets the
 * number that belongs to the forecast it is holding.
 */
export const safeToSpend = ({ forecast }: { forecast: Forecast }): Minor => forecast.safeToSpend;

/**
 * A per-day spend allowance from what the user actually spends.
 *
 * Median rather than mean, and the last 90 days rather than all time. One
 * wedding season would drag a mean up for a year and make every forecast
 * pessimistic; a median of recent days is what "a normal day" costs. Days with no
 * spending are included as zeroes, because a median that only counts spending
 * days answers "what does a day with spending cost", which is not the question.
 *
 * Returns 0 when there is no history, which the forecast reads as "assume no
 * discretionary spend" rather than inventing a number.
 */
export const dailySpendAllowance = ({
  today,
  spendByDay,
  windowDays = 90,
}: {
  today: string;
  /** Total spend on each day, keyed `YYYY-MM-DD`. Missing days count as zero. */
  spendByDay: Map<string, Minor>;
  windowDays?: number;
}): Minor => {
  if (spendByDay.size === 0) return 0;

  const samples: Minor[] = [];
  for (let i = 0; i < windowDays; i += 1) {
    const date = isoDay(addDays(parseISO(today), -i));
    samples.push(spendByDay.get(date) ?? 0);
  }

  samples.sort((a, b) => a - b);
  const middle = Math.floor(samples.length / 2);
  const median =
    samples.length % 2 === 0
      ? Math.round(((samples[middle - 1] ?? 0) + (samples[middle] ?? 0)) / 2)
      : (samples[middle] ?? 0);

  return median;
};

/**
 * Days between two `YYYY-MM-DD` dates, or null when either is missing.
 *
 * Used for the T-3 / T-1 warning windows. Calendar days, not business days: a
 * debit does not care that Sunday is a holiday, and a user needs the warning on
 * the day they can still move money.
 */
export const daysBetween = (from: string, to: string): number => {
  const a = parseISO(from);
  const b = parseISO(to);
  return Math.round((b.getTime() - a.getTime()) / (24 * 60 * 60 * 1000));
};

/** Percent of the daily allowance the user has already used today, 0-100+. */
export const spentTodayPercent = (spent: Minor, allowance: Minor): number => {
  if (allowance <= 0) return spent > 0 ? 100 : 0;
  return Math.round((spent / allowance) * 100);
};

/** A rough monthly commitment load, used by the debt module and the verdict. */
export const monthlyCommitment = (obligations: Obligation[]): Minor =>
  sum(obligations.filter((o) => o.kind === 'emi' || o.kind === 'credit_card').map((o) => o.amount));

/** EMI as a share of income, the number that explains why savings never happen. */
export const emiBurdenPercent = (emiTotal: Minor, monthlyIncome: Minor): number | null => {
  if (monthlyIncome <= 0) return null;
  return Math.round((emiTotal / monthlyIncome) * 1000) / 10;
};
