import { type BounceRisk, type BounceRiskResult, fundingNeeded } from './bounce-risk';
import { daysBetween, type Forecast } from './forecast';
import { formatMinor, sub, type Minor } from './money';
import { type ObligationKind } from './types';

/**
 * The one action on the home screen.
 *
 * The product promise is "one next action", and that is a hard constraint, not a
 * layout preference. A dashboard with six cards and five warnings is a dashboard
 * the user closes. So this module takes everything the ledger knows and returns
 * exactly one thing to do, ranked by what it costs to ignore.
 *
 * The ranking is by *consequence per day of delay*, not by size or recency:
 *
 *   1. A debit that will bounce today or tomorrow. A bounced EMI is a credit-score
 *      mark that takes years to clear and a penalty fee; nothing else on this list
 *      costs that much.
 *   2. A shortfall that needs money moved before the debit.
 *   3. Spending that has already exceeded today's safe-to-spend, which is the
 *      earliest warning that tomorrow's debit is at risk.
 *   4. A subscription that renewed and is not being used.
 *   5. Nothing. Which is a real answer and has to read as one.
 *
 * `null` is a legitimate return and the UI must render it as reassurance rather
 * than an empty state, because "nothing to fix" is the outcome the user is paying
 * for.
 */

export type ActionUrgency = 'now' | 'today' | 'this_week' | 'none';

export type NextAction = {
  /** Stable id, so the client can key it and analytics can count it. */
  id: string;
  urgency: ActionUrgency;
  /** A short imperative line. The only sentence most users will read. */
  title: string;
  /** One supporting sentence with the number in it. May be empty. */
  detail: string;
  /** Where the button goes, when there is somewhere to go. */
  href: string | null;
  /** The button's label. */
  cta: string | null;
  /** What it costs if ignored, in the user's currency. Null when not quantifiable. */
  costIfIgnored: Minor | null;
};

const KIND_LABEL: Record<ObligationKind, string> = {
  emi: 'EMI',
  credit_card: 'card payment',
  rent: 'rent',
  bill: 'bill',
  sip: 'SIP',
  insurance: 'insurance premium',
  other: 'payment',
};

const whenPhrase = (daysUntil: number): string => {
  if (daysUntil === 0) return 'today';
  if (daysUntil === 1) return 'tomorrow';
  return `in ${daysUntil} days`;
};

/**
 * Turns the risk set into the single most valuable action.
 *
 * Deliberately not "the first risk". The first risk by date might be a 300 rupee
 * bill while a 40,000 EMI bounces the day after, and telling somebody to top up
 * for the bill is technically correct and practically useless. Among risks inside
 * the same urgency band, the largest shortfall wins, because that is the one that
 * cannot be absorbed.
 */
export const chooseNextAction = ({
  currency,
  forecast,
  risks,
  safeToSpend,
  spentToday,
  leak,
}: {
  currency: string;
  forecast: Forecast;
  risks: BounceRiskResult;
  safeToSpend: Minor;
  spentToday: Minor;
  /** The largest unused subscription found, when an audit has run. */
  leak?: { name: string; amount: Minor } | null;
}): NextAction => {
  const money = (value: Minor) => formatMinor(value, { currency });

  /**
   * Band one: a debit that fails within a day, or one that fails at all and
   * cannot be fixed by spending less.
   */
  const imminent = risks.risks
    .filter((risk) => risk.daysUntil <= 1 || risk.certainty === 'confirmed')
    .sort((a, b) => b.shortfall - a.shortfall || a.daysUntil - b.daysUntil);

  const urgent = imminent[0] ?? risks.risks[0];

  if (urgent) {
    const needed = fundingNeeded(risks.risks.filter((risk) => risk.daysUntil <= urgent.daysUntil));
    const isToday = urgent.daysUntil === 0;

    return {
      id: `bounce:${urgent.obligationId}`,
      urgency: isToday || urgent.daysUntil <= 1 ? 'now' : 'today',
      title: `Move ${money(needed)} before the ${KIND_LABEL[urgent.kind]} on ${whenPhrase(urgent.daysUntil)}`,
      detail: describeRisk(urgent, money),
      href: '/calendar',
      cta: 'See what is due',
      costIfIgnored: urgent.shortfall,
    };
  }

  /**
   * Band two: today's spending has passed what was safe. Not yet a bounce, but
   * the only moment the user can still do something about it.
   */
  if (safeToSpend > 0 && spentToday > safeToSpend) {
    const over = sub(spentToday, safeToSpend);
    return {
      id: 'overspend',
      urgency: 'today',
      title: `You are ${money(over)} past today's safe limit`,
      detail: `Today's limit is ${money(safeToSpend)}. Spending less than that for the rest of the day keeps every debit covered.`,
      href: '/transactions',
      cta: 'Review today',
      costIfIgnored: over,
    };
  }

  /**
   * Band three: a subscription that renewed and is not being used. Small money,
   * but it is the one thing on this list the user can cancel in a minute and never
   * miss, which makes it the right answer on a quiet day.
   */
  if (leak) {
    return {
      id: `leak:${leak.name}`,
      urgency: 'this_week',
      title: `Cancel ${leak.name} if you no longer use it`,
      detail: `${money(leak.amount)} a month leaves the account for a subscription that has not had a matching transaction in 90 days.`,
      href: '/subscriptions',
      cta: 'Audit subscriptions',
      costIfIgnored: leak.amount,
    };
  }

  /**
   * Band four: nothing to fix.
   *
   * The detail names the next debit and its date, so the reassurance is anchored
   * to something real rather than a generic thumbs up. A user who is told "all
   * good" with no evidence learns not to trust the screen.
   */
  const nextDebit = forecast.points
    .flatMap((p) => p.obligations)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate))[0];

  return {
    id: 'clear',
    urgency: 'none',
    title: 'Nothing needs you today',
    detail: nextDebit
      ? `The next debit is ${nextDebit.name} on ${nextDebit.dueDate}, and the balance covers it.`
      : `No debits are scheduled before ${forecast.nextSalaryDate ?? forecast.to}.`,
    href: '/calendar',
    cta: 'See the month',
    costIfIgnored: null,
  };
};

/**
 * The supporting sentence for a risk.
 *
 * Written as the user's own situation, with the number that matters in it. Two
 * shapes: one where the balance is short, one where the balance is fine but the
 * spend allowance eats into it. Presenting the second as the first is how an app
 * cries wolf.
 */
const describeRisk = (risk: BounceRisk, money: (value: Minor) => string): string => {
  const due = `${risk.name} is ${money(risk.amount)} on ${risk.dueDate}`;

  if (risk.certainty === 'confirmed') {
    return `${due}, and the balance that morning is projected at ${money(risk.projectedBalance)}.`;
  }

  return `${due}. The balance covers it, but not if you spend as usual between now and then.`;
};

/**
 * The daily safe-to-spend line, as a sentence.
 *
 * Lives here rather than in the component so the number and the words cannot
 * drift: the same function produces both, and a UI that formats its own version
 * of the figure is a UI that eventually disagrees with the API.
 */
export const describeSafeToSpend = ({
  amount,
  currency,
  daysUntilSalary,
  hasSalaryDate,
}: {
  amount: Minor;
  currency: string;
  daysUntilSalary: number | null;
  hasSalaryDate: boolean;
}): string => {
  const money = formatMinor(amount, { currency });

  if (amount <= 0) {
    return 'Nothing is safe to spend today. Every rupee is already committed to a debit.';
  }

  if (!hasSalaryDate || daysUntilSalary === null) {
    return `${money} a day keeps every scheduled debit covered.`;
  }

  if (daysUntilSalary === 0) {
    return `Salary lands today. ${money} is safe to spend until then.`;
  }

  return `${money} a day for the next ${daysUntilSalary} ${daysUntilSalary === 1 ? 'day' : 'days'}, until salary.`;
};

/** Convenience for the home screen: how far away payday is. */
export const daysUntilSalary = (today: string, forecast: Forecast): number | null => {
  if (!forecast.nextSalaryDate) return null;
  return daysBetween(today, forecast.nextSalaryDate);
};
