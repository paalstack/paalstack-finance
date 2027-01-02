import { daysBetween, type Forecast } from './forecast';
import { add, sub, type Minor } from './money';
import { type Obligation } from './types';

/**
 * Bounce risk: the debit that will fail because the money is not there.
 *
 * This is the product's central claim, so the rule is narrow and stated in one
 * place. A risk exists when a specific debit, on a specific day, cannot be met
 * from the balance that is projected to be in the account that morning. Not
 * "spending is high", not "the month looks tight" - a named debit, a named day,
 * a shortfall in rupees.
 *
 * Three consequences follow, and each one is a defect the loose version has:
 *
 *   1. **One alert per debit, not one per user per day.** A user with three EMIs
 *      in a week needs to know which one fails. A single "you may bounce
 *      something" is the alert people learn to ignore.
 *   2. **The warning window is counted from the debit's own date.** T-3 means
 *      three days before *that* EMI, not three days before the end of the month.
 *   3. **A shortfall inside the buffer is not a shortfall.** The buffer is money
 *      the user told us not to spend, so a debit that is covered only by dipping
 *      into it is a risk, and the forecast has already netted it out. That is why
 *      this reads `forecast.startingBalance` and not the raw account balance.
 */

export type BounceRisk = {
  obligationId: string;
  name: string;
  kind: Obligation['kind'];
  dueDate: string;
  amount: Minor;
  /** Days from today to the debit. 0 means it is today. */
  daysUntil: number;
  /** The balance projected on the morning of the debit, before it clears. */
  projectedBalance: Minor;
  /** How much is missing. Always positive. */
  shortfall: Minor;
  /**
   * `confirmed` when the shortfall exists with no discretionary spend assumed;
   * `likely` when it only appears once the daily spend allowance is included.
   * The distinction decides the wording: "your rent will bounce" against "your
   * rent may bounce if you spend as usual".
   */
  certainty: 'confirmed' | 'likely';
};

export type BounceRiskResult = {
  risks: BounceRisk[];
  /** The nearest debit at risk, which is the one the home screen leads with. */
  mostUrgent: BounceRisk | null;
  /** Every debit that would fail, counted, so a summary can say "2 of 4". */
  atRiskCount: number;
  /** Debits inside the window that are fully covered. */
  coveredCount: number;
};

/**
 * Finds the debits that will not be met.
 *
 * `warningDays` bounds how far ahead to look, because a risk six weeks out is
 * noise: the user cannot act on it and the forecast will have changed twice
 * before it arrives. Default 3 matches the product promise of T-3.
 *
 * A debit due today is included at `daysUntil: 0`. That is the case where the
 * alert is least useful and most important: the money has to be moved now, and
 * silence because "the window already passed" is the worst possible answer.
 */
export const detectBounceRisk = ({
  forecast,
  today,
  warningDays = 3,
  includeToday = true,
}: {
  forecast: Forecast;
  today: string;
  warningDays?: number;
  includeToday?: boolean;
}): BounceRiskResult => {
  const risks: BounceRisk[] = [];
  let coveredCount = 0;

  for (const point of forecast.points) {
    const daysUntil = daysBetween(today, point.date);

    if (daysUntil < 0) continue;
    if (daysUntil === 0 && !includeToday) continue;
    if (daysUntil > warningDays) continue;

    /**
     * The balance the debit has to come out of is the opening balance, not the
     * closing one. The closing balance is after the debit, so comparing the debit
     * to it would report a shortfall of `amount` for every covered payment.
     */
    for (const obligation of point.obligations) {
      const afterDebit = sub(point.opening, obligation.amount);

      if (afterDebit >= 0) {
        coveredCount += 1;
        continue;
      }

      /**
       * A negative opening balance is already a shortfall, and the missing money
       * is the whole debit plus the hole. Reported as one number because that is
       * what has to be found: "you are 3,400 short for the rent", not two lines.
       */
      const shortfall = Math.abs(afterDebit);

      risks.push({
        obligationId: obligation.id,
        name: obligation.name,
        kind: obligation.kind,
        dueDate: obligation.dueDate,
        amount: obligation.amount,
        daysUntil,
        projectedBalance: point.opening,
        shortfall,
        /**
         * Confirmed when the account is short even with no discretionary spending
         * counted. If the no-spend balance covers the debit, the risk only exists
         * because of the spend allowance, so it is likely, not certain.
         */
        certainty: point.openingNoSpend >= obligation.amount ? 'likely' : 'confirmed',
      });
    }
  }

  /**
   * Sorted by date, then by size. The user acts on the earliest, and among
   * several on one day the largest is the one worth naming first.
   */
  risks.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || b.shortfall - a.shortfall);

  return {
    risks,
    mostUrgent: risks[0] ?? null,
    atRiskCount: risks.length,
    coveredCount,
  };
};

/**
 * The debits that are covered, but only just.
 *
 * Used for the softer "this one is tight" line beside the hard risk. A debit that
 * clears with 200 rupees left is not safe in any useful sense: one auto-debit for
 * a subscription and it bounces. `threshold` is a percentage of the debit itself,
 * so a 25,000 rent is treated as tight at a different absolute margin than a 700
 * electricity bill, which is the correct behaviour.
 */
export const tightDebits = ({
  forecast,
  today,
  warningDays = 7,
  thresholdPercent = 10,
}: {
  forecast: Forecast;
  today: string;
  warningDays?: number;
  thresholdPercent?: number;
}): { obligation: Obligation; dueDate: string; margin: Minor; daysUntil: number }[] => {
  const tight: { obligation: Obligation; dueDate: string; margin: Minor; daysUntil: number }[] = [];

  for (const point of forecast.points) {
    const daysUntil = daysBetween(today, point.date);
    if (daysUntil < 0 || daysUntil > warningDays) continue;

    for (const obligation of point.obligations) {
      const margin = sub(point.opening, obligation.amount);
      if (margin < 0) continue;

      const threshold = Math.floor((obligation.amount * thresholdPercent) / 100);
      if (margin <= threshold) {
        tight.push({ obligation, dueDate: point.date, margin, daysUntil });
      }
    }
  }

  return tight.sort((a, b) => a.daysUntil - b.daysUntil);
};

/**
 * The total that has to be found to clear every debit at risk in the window.
 *
 * Not the sum of the shortfalls. Two debits at risk on the same day share one
 * hole: if the balance is 1,000 short and two debits of 5,000 are due, the user
 * needs 9,000, not 1,000 twice. This walks the days and accumulates the largest
 * deficit reached, which is the number a user has to transfer in.
 */
export const fundingNeeded = (risks: BounceRisk[]): Minor => {
  if (risks.length === 0) return 0;

  const byDate = new Map<string, BounceRisk[]>();
  for (const risk of risks) {
    const list = byDate.get(risk.dueDate) ?? [];
    list.push(risk);
    byDate.set(risk.dueDate, list);
  }

  let needed = 0;
  let worst = 0;

  for (const date of [...byDate.keys()].sort()) {
    const dayRisks = byDate.get(date) ?? [];
    /** Every risk on a day shares the same projected balance. */
    const opening = dayRisks[0]?.projectedBalance ?? 0;
    const totalDue = dayRisks.reduce((total, risk) => add(total, risk.amount), 0);
    const deficit = Math.max(0, -sub(opening, totalDue));
    worst = Math.max(worst, deficit);
    needed = Math.max(needed, deficit);
  }

  return Math.max(needed, worst);
};
