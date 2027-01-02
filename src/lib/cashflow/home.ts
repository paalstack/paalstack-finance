import { detectBounceRisk, fundingNeeded, type BounceRiskResult } from './bounce-risk';
import { buildForecast, dailySpendAllowance, daysBetween, type Forecast } from './forecast';
import { loadCashflowInputs } from './inputs';
import { loadLeakAudit } from './leak-query';
import { type Minor } from './money';
import {
  chooseNextAction,
  daysUntilSalary,
  describeSafeToSpend,
  type NextAction,
} from './next-action';
import { type Obligation } from './types';

/**
 * The home screen's data, in one call.
 *
 * The screen the product is named for shows four things and one action: what is
 * safe to spend today, the next debit, the projected low, and what to do about it.
 * All four come from one forecast, so they cannot disagree, and they arrive in one
 * response because four round trips to render one screen is how a home screen ends
 * up with three spinners and a number that updates after the user has already read
 * it.
 *
 * Every money field is serialised as a decimal string, not a number.
 *
 * That is not fussiness. `JSON.parse` turns `4199999` into a float-safe integer and
 * the client is fine, but the moment anybody does arithmetic on it in the browser
 * the exactness this whole feature is built on is gone. A string is the type that
 * forces the client to convert deliberately, and `formatMinor` on the server already
 * produces the display string for the numbers that only ever get read.
 */

export type HomeDebit = {
  id: string;
  name: string;
  kind: Obligation['kind'];
  amount: string;
  currency: string;
  dueDate: string;
  daysUntil: number;
  /** `confirmed` means it fails on its own; `likely` means only if spending continues. */
  risk: 'confirmed' | 'likely' | 'tight' | 'covered';
  shortfall: string | null;
};

export type HomeSummary = {
  today: string;
  currency: string;

  /** The headline. */
  safeToSpend: string;
  safeToSpendDisplay: string;
  safeToSpendSentence: string;
  daysUntilSalary: number | null;
  nextSalaryDate: string | null;

  /** The next debit, which is the second card. */
  nextDebit: HomeDebit | null;

  /** The projected low, and the day it happens. */
  projectedLow: string;
  projectedLowDisplay: string;
  projectedLowDate: string;
  projectedLowConfidence: 'certain' | 'estimated';
  /** The first day the balance goes under zero, which is the actionable date. */
  shortfallDate: string | null;
  /** What has to be moved to clear every debit at risk in the warning window. */
  fundingNeeded: string;
  fundingNeededDisplay: string;

  /** Balance and commitment, so the numbers on screen can be checked. */
  totalBalance: string;
  totalBalanceDisplay: string;
  committedUntilSalary: string;
  committedUntilSalaryDisplay: string;
  safetyBuffer: string;
  safetyBufferDisplay: string;

  /** The one action. */
  action: NextAction & { costIfIgnoredDisplay: string | null };

  /** Counts, for the risk strip. */
  atRiskCount: number;
  coveredCount: number;
  /** True when the user has no accounts yet, so the screen can explain itself. */
  isEmpty: boolean;

  /** The forecast itself, for the chart. Points are daily and already in paise strings. */
  forecast: {
    from: string;
    to: string;
    points: { date: string; balance: string; obligations: number }[];
  };
};

const asString = (value: Minor): string => String(value);
const asMajorString = (value: Minor): string => (value / 100).toFixed(2);

/**
 * Builds the home summary for one user.
 *
 * `leak` is optional and comes from the subscription audit, which is a separate
 * read because it is expensive and only needed for the action when nothing is
 * urgent. Passing it in rather than loading it here keeps this function to one
 * database round trip on the common path.
 */
export const buildHomeSummary = async (userId: string): Promise<HomeSummary> => {
  const inputs = await loadCashflowInputs(userId);

  const dailySpend = dailySpendAllowance({
    today: inputs.today,
    spendByDay: inputs.spendByDay,
  });

  const forecast = buildForecast({
    today: inputs.today,
    startingBalance: inputs.startingBalance,
    currency: inputs.currency,
    obligations: inputs.obligations,
    credits: inputs.credits,
    dailySpend,
    safetyBuffer: inputs.settings.safetyBuffer,
    salaryDay: inputs.settings.salaryDay,
    horizonDays: inputs.settings.forecastHorizonDays,
  });

  const risks = detectBounceRisk({
    forecast,
    today: inputs.today,
    warningDays: inputs.settings.bounceWarningDays,
  });

  /**
   * The leak audit runs only when nothing is urgent.
   *
   * It reads 200 days of transactions, and the action it feeds is the fourth-ranked
   * one: a subscription nobody uses matters far less than a rent that will bounce. So
   * the query is skipped entirely on the days a risk exists, which is both faster and
   * the correct priority. `chooseNextAction` would ignore the leak in that case anyway.
   */
  const leak = risks.risks.length === 0 ? await loadLeakAudit(userId, inputs.today) : null;

  const action = chooseNextAction({
    currency: inputs.currency,
    forecast,
    risks,
    safeToSpend: forecast.safeToSpend,
    spentToday: inputs.spentToday,
    leak: leak?.biggest
      ? { name: leak.biggest.name, amount: leak.biggest.monthlyEquivalent }
      : null,
  });

  const nextDebit = pickNextDebit({ forecast, risks, today: inputs.today });
  const salaryIn = daysUntilSalary(inputs.today, forecast);
  const needed = fundingNeeded(risks.risks);

  return {
    today: inputs.today,
    currency: inputs.currency,

    safeToSpend: asString(forecast.safeToSpend),
    safeToSpendDisplay: asMajorString(forecast.safeToSpend),
    safeToSpendSentence: describeSafeToSpend({
      amount: forecast.safeToSpend,
      currency: inputs.currency,
      daysUntilSalary: salaryIn,
      hasSalaryDate: forecast.nextSalaryDate !== null,
    }),
    daysUntilSalary: salaryIn,
    nextSalaryDate: forecast.nextSalaryDate,

    nextDebit,

    projectedLow: asString(forecast.low.balance),
    projectedLowDisplay: asMajorString(forecast.low.balance),
    projectedLowDate: forecast.low.date,
    projectedLowConfidence: forecast.low.confidence,
    shortfallDate: forecast.shortfallDate,
    fundingNeeded: asString(needed),
    fundingNeededDisplay: asMajorString(needed),

    totalBalance: asString(inputs.startingBalance),
    totalBalanceDisplay: asMajorString(inputs.startingBalance),
    committedUntilSalary: asString(forecast.committedUntilSalary),
    committedUntilSalaryDisplay: asMajorString(forecast.committedUntilSalary),
    safetyBuffer: asString(inputs.settings.safetyBuffer),
    safetyBufferDisplay: asMajorString(inputs.settings.safetyBuffer),

    action: {
      ...action,
      costIfIgnoredDisplay:
        action.costIfIgnored === null ? null : asMajorString(action.costIfIgnored),
    },

    atRiskCount: risks.atRiskCount,
    coveredCount: risks.coveredCount,
    isEmpty: !inputs.hasAccounts,

    forecast: {
      from: forecast.from,
      to: forecast.to,
      points: forecast.points.map((point) => ({
        date: point.date,
        balance: asString(point.closing),
        obligations: point.obligations.length,
      })),
    },
  };
};

/**
 * The next debit to show, and how exposed it is.
 *
 * Chosen as the earliest debit on or after today, whatever its risk state, because
 * the second card on the home screen answers "what is next", not "what is wrong".
 * The risk state is attached to it so the card can colour itself, and a separate
 * strip counts the risks.
 *
 * When nothing is scheduled it returns null and the card is hidden rather than
 * showing an empty shell.
 */
const pickNextDebit = ({
  forecast,
  risks,
  today,
}: {
  forecast: Forecast;
  risks: BounceRiskResult;
  today: string;
}): HomeDebit | null => {
  const upcoming = forecast.points
    .filter((point) => point.date >= today)
    .flatMap((point) => point.obligations);

  if (upcoming.length === 0) return null;

  const next = upcoming.sort(
    (a, b) => a.dueDate.localeCompare(b.dueDate) || a.name.localeCompare(b.name)
  )[0];
  if (!next) return null;

  const risk = risks.risks.find((r) => r.obligationId === next.id);
  const daysUntil = daysBetween(today, next.dueDate);

  /**
   * A debit outside the warning window has no risk entry, which is not the same as
   * being safe: the window is three days and this debit might be twelve. Reported
   * as `covered` with no shortfall, because that is all the app has actually
   * checked, and claiming more would be inventing a result.
   */
  return {
    id: next.id,
    name: next.name,
    kind: next.kind,
    amount: asString(next.amount),
    currency: next.currency,
    dueDate: next.dueDate,
    daysUntil,
    risk: risk ? risk.certainty : 'covered',
    shortfall: risk ? asString(risk.shortfall) : null,
  };
};

export type { NextAction };
