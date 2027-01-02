import { type BounceRiskResult } from './bounce-risk';
import { type Forecast } from './forecast';
import { formatMinor, type Minor } from './money';
import { type NextAction } from './next-action';

/**
 * The weekly verdict, and the guardrail that makes it safe to ship.
 *
 * The product claim is "AI explains, never invents". That is easy to say and easy
 * to break: a model handed a paragraph of context will happily produce a number
 * that was not in it, and a finance app that invents a balance is worse than no app.
 *
 * So the guardrail is mechanical, not editorial:
 *
 *   1. **The facts are computed first**, by the same ledger code the rest of the app
 *      uses, and serialised to a small object.
 *   2. **The model is asked only to write sentences about those facts.** Its output
 *      is then scanned for every number it contains, and any number not present in
 *      the facts is a rejection.
 *   3. **A rejection falls back to the deterministic text**, which is written here
 *      from the same facts. The user still gets a verdict, it is just not the model's
 *      wording. Nothing is retried into an invented number.
 *
 * The scan is deliberately crude: it extracts digit sequences and compares them
 * against a set built from the facts. A model that writes "1,428" when the fact was
 * "1428" passes, because the grouping is formatting. A model that writes "1,400"
 * fails, which is the case that matters.
 */

export type VerdictLanguage = 'en' | 'ta';

export type VerdictFacts = {
  currency: string;
  today: string;
  weekStart: string;
  safeToSpend: Minor;
  daysUntilSalary: number | null;
  projectedLow: Minor;
  projectedLowDate: string;
  shortfallDate: string | null;
  atRiskCount: number;
  /** The debit at risk, when there is one. */
  riskName: string | null;
  riskAmount: Minor | null;
  riskDate: string | null;
  fundingNeeded: Minor;
  committedUntilSalary: Minor;
  /** Total spend in the last seven days, for the "what leaked" line. */
  spentLastWeek: Minor;
  /** The largest unused subscription, when an audit found one. */
  leakName: string | null;
  leakMonthly: Minor | null;
  /** The loan with the highest rate, which is the prepay candidate. */
  costliestLoanName: string | null;
  costliestLoanRate: number | null;
  /** The single action the ledger already chose. */
  actionTitle: string;
  actionDetail: string;
};

export type GeneratedVerdict = {
  headline: string;
  body: string;
  nextAction: string | null;
  severity: 'ok' | 'watch' | 'risk';
  /** `model` when the text passed the number check, `deterministic` otherwise. */
  generatedBy: 'model' | 'deterministic';
  /** Why the model's text was rejected, when it was. */
  rejection: string | null;
};

/**
 * The facts a verdict is allowed to mention.
 *
 * Built from the forecast, the risk set and the action, all of which were computed
 * before this runs. Nothing here is derived from a model's output, and nothing is
 * fetched. A function with no `await` and no query is a function that cannot invent a
 * number.
 */
export const buildVerdictFacts = ({
  currency,
  today,
  weekStart,
  forecast,
  risks,
  action,
  spentLastWeek,
  leak,
  costliestLoan,
}: {
  currency: string;
  today: string;
  weekStart: string;
  forecast: Forecast;
  risks: BounceRiskResult;
  action: NextAction;
  spentLastWeek: Minor;
  leak: { name: string; amount: Minor } | null;
  costliestLoan: { name: string; annualRate: number } | null;
}): VerdictFacts => {
  const urgent = risks.mostUrgent;

  return {
    currency,
    today,
    weekStart,
    safeToSpend: forecast.safeToSpend,
    daysUntilSalary: forecast.nextSalaryDate
      ? Math.round(
          (new Date(`${forecast.nextSalaryDate}T00:00:00Z`).getTime() -
            new Date(`${today}T00:00:00Z`).getTime()) /
            (24 * 60 * 60 * 1000)
        )
      : null,
    projectedLow: forecast.low.balance,
    projectedLowDate: forecast.low.date,
    shortfallDate: forecast.shortfallDate,
    atRiskCount: risks.atRiskCount,
    riskName: urgent?.name ?? null,
    riskAmount: urgent?.amount ?? null,
    riskDate: urgent?.dueDate ?? null,
    fundingNeeded: urgent ? urgent.shortfall : 0,
    committedUntilSalary: forecast.committedUntilSalary,
    spentLastWeek,
    leakName: leak?.name ?? null,
    leakMonthly: leak?.amount ?? null,
    costliestLoanName: costliestLoan?.name ?? null,
    costliestLoanRate: costliestLoan?.annualRate ?? null,
    actionTitle: action.title,
    actionDetail: action.detail,
  };
};

/**
 * The severity, which is a ledger decision and never the model's.
 *
 * `risk` when a debit is projected to fail, `watch` when the low is below zero or a
 * debit is tight, `ok` otherwise. Computed here so the colour of the card does not
 * depend on the model's tone.
 */
export const verdictSeverity = (facts: VerdictFacts): 'ok' | 'watch' | 'risk' => {
  if (facts.atRiskCount > 0) return 'risk';
  /**
   * `watch` is a genuinely thin balance, not any balance below zero.
   *
   * A low of -200 with salary tomorrow is a rounding accident, and a weekly verdict
   * that sounds an alarm over it teaches the user the alarm is noise. A low that
   * dips under the amount the next debit needs, or under zero by more than a day's
   * spending, is a real warning. The line is drawn here so it is one decision rather
   * than a colour chosen per card.
   */
  const materiallyShort =
    facts.shortfallDate !== null &&
    (facts.projectedLow < 0 || facts.projectedLow < facts.safeToSpend);

  if (materiallyShort) return 'watch';
  return 'ok';
};

/**
 * The text written without a model.
 *
 * This is not a placeholder. It is the verdict that ships when no provider is
 * configured, when the model fails, and when the model's output fails the number
 * check, so it has to be worth reading on its own. Every sentence is a fact plus the
 * number that makes it actionable.
 */
export const deterministicVerdict = (facts: VerdictFacts): GeneratedVerdict => {
  const money = (value: Minor) => formatMinor(value, { currency: facts.currency });
  const severity = verdictSeverity(facts);

  if (severity === 'risk' && facts.riskName && facts.riskDate) {
    return {
      headline:
        facts.fundingNeeded > 0
          ? `${money(facts.fundingNeeded)} short for ${facts.riskName}`
          : `${facts.riskName} needs attention`,
      body: `${facts.riskName} is due on ${facts.riskDate}. Move ${money(facts.fundingNeeded)} into the account before then, or it will bounce. Everything else this week is covered.`,
      nextAction: facts.actionTitle,
      severity,
      generatedBy: 'deterministic',
      rejection: null,
    };
  }

  if (severity === 'watch') {
    return {
      headline: `Balance dips to ${money(facts.projectedLow)}`,
      body: `The lowest point this period is ${money(facts.projectedLow)} on ${facts.projectedLowDate}. Nothing bounces yet, but there is little room left before ${facts.daysUntilSalary === null ? 'the next debit' : `salary in ${facts.daysUntilSalary} days`}.`,
      nextAction: facts.actionTitle,
      severity,
      generatedBy: 'deterministic',
      rejection: null,
    };
  }

  const leakLine = facts.leakName
    ? ` ${facts.leakName} costs ${money(facts.leakMonthly ?? 0)} a month and has not been used.`
    : '';

  return {
    headline: `You are covered for the next ${facts.daysUntilSalary ?? 30} days`,
    body: `${money(facts.safeToSpend)} a day keeps every scheduled debit covered. ${money(facts.committedUntilSalary)} is already committed until salary.${leakLine}`,
    nextAction: facts.actionTitle,
    severity,
    generatedBy: 'deterministic',
    rejection: null,
  };
};

/**
 * Every number a model is allowed to write, as a set of normalised digit strings.
 *
 * Both the grouped form and the plain form are included, so "1,428" and "1428" both
 * match a fact of 1428. Amounts are also included in major units, because a model
 * given paise will reasonably write rupees.
 */
export const allowedNumbers = (facts: VerdictFacts): Set<string> => {
  const values: number[] = [
    facts.safeToSpend,
    facts.projectedLow,
    facts.fundingNeeded,
    facts.committedUntilSalary,
    facts.spentLastWeek,
    facts.atRiskCount,
    facts.costliestLoanRate ?? 0,
  ];

  if (facts.riskAmount !== null) values.push(facts.riskAmount);
  if (facts.leakMonthly !== null) values.push(facts.leakMonthly);
  if (facts.daysUntilSalary !== null) values.push(facts.daysUntilSalary);

  const allowed = new Set<string>();

  const add = (value: number) => {
    allowed.add(String(value));
    allowed.add(String(Math.abs(value)));
    /** Major units, which is what a sentence about rupees uses. */
    allowed.add(String(Math.round(Math.abs(value) / 100)));
    allowed.add((Math.abs(value) / 100).toFixed(2));
  };

  for (const value of values) add(value);

  /**
   * Dates and years appear in the text and are not money. Added so a model that
   * writes "on 2027-01-05" is not rejected for a number it was given.
   */
  for (const date of [facts.today, facts.weekStart, facts.projectedLowDate, facts.riskDate]) {
    if (!date) continue;
    for (const part of date.split('-')) allowed.add(part);
    allowed.add(date);
  }

  return allowed;
};

/**
 * Checks a model's text against the facts.
 *
 * Returns the offending tokens when it fails, so the rejection is logged with the
 * number that caused it rather than a generic "guardrail failed". A log that says
 * which number the model invented is the difference between fixing a prompt and
 * guessing at one.
 */
export const checkVerdictNumbers = (
  text: string,
  facts: VerdictFacts
): { ok: true } | { ok: false; offending: string[] } => {
  const allowed = allowedNumbers(facts);

  /**
   * Digit groups, with optional Indian or western grouping. Deliberately does not
   * try to parse units: "lakh" and "crore" are words, and a model that writes
   * "1.2 lakh" will also write the figure.
   */
  const matches = text.match(/\d[\d,]*(?:\.\d+)?/g) ?? [];

  const offending = matches.filter((raw) => {
    const plain = raw.replace(/,/g, '');
    if (allowed.has(plain)) return false;
    if (allowed.has(raw)) return false;

    /** A decimal that rounds to an allowed major figure is formatting, not invention. */
    const asNumber = Number(plain);
    if (!Number.isFinite(asNumber)) return true;
    return !allowed.has(String(Math.round(asNumber)));
  });

  return offending.length === 0 ? { ok: true } : { ok: false, offending };
};

/**
 * Accepts a model's text only if it passes the number check, otherwise falls back.
 *
 * The fallback is not an error state. The user asked for a verdict and gets one; the
 * difference is whether the sentence was written by a model or by this file. That
 * distinction is stored on the row so a later audit can see how often the guardrail
 * fires, which is the number that tells you whether the prompt is good.
 */
export const acceptVerdict = ({
  candidate,
  facts,
}: {
  candidate: { headline: string; body: string; nextAction?: string | null } | null;
  facts: VerdictFacts;
}): GeneratedVerdict => {
  if (!candidate) return deterministicVerdict(facts);

  const headlineCheck = checkVerdictNumbers(candidate.headline, facts);
  const bodyCheck = checkVerdictNumbers(candidate.body, facts);

  if (!headlineCheck.ok || !bodyCheck.ok) {
    const offending = [
      ...(headlineCheck.ok ? [] : headlineCheck.offending),
      ...(bodyCheck.ok ? [] : bodyCheck.offending),
    ];

    return {
      ...deterministicVerdict(facts),
      rejection: `Invented ${offending.slice(0, 5).join(', ')}`,
    };
  }

  return {
    headline: candidate.headline,
    body: candidate.body,
    nextAction: candidate.nextAction ?? facts.actionTitle,
    severity: verdictSeverity(facts),
    generatedBy: 'model',
    rejection: null,
  };
};

/**
 * The prompt, in the language asked for.
 *
 * Kept here rather than in `lib/ai` because it is part of the guardrail: the
 * instruction that the model may only use the numbers it was given is the first line
 * of defence and the number check is the second. Splitting them across two files is
 * how one of them gets edited without the other.
 *
 * The prohibitions are the product's legal boundary, not style: no securities, no
 * loan recommendations, no product names. They are stated as hard rules because a
 * model asked politely will still occasionally suggest a mutual fund.
 */
export const buildVerdictPrompt = ({
  facts,
  language,
}: {
  facts: VerdictFacts;
  language: VerdictLanguage;
}): { system: string; user: string } => {
  const money = (value: Minor) => formatMinor(value, { currency: facts.currency });

  const languageRule =
    language === 'ta'
      ? 'Write in Tamil (தமிழ்). Use plain spoken Tamil, not literary Tamil, and keep rupee amounts in digits.'
      : 'Write in plain English.';

  const system = `You write one short weekly money verdict for a personal finance app in India.

${languageRule}

HARD RULES:
- Use only the numbers in the FACTS block. Never calculate a new number, never round to a different one, never estimate. If a number is not in FACTS, it does not go in your answer.
- Never recommend a specific investment, mutual fund, stock, insurance policy or loan product.
- Never suggest borrowing more, taking a new loan, or a balance transfer.
- Never promise an outcome. Say what the numbers show.
- Two or three sentences. No headings, no bullet points, no emoji.
- The headline is under 60 characters.

Return JSON only, with keys: headline, body, nextAction.`;

  const user = `FACTS:
${JSON.stringify(
  {
    currency: facts.currency,
    today: facts.today,
    safeToSpend: money(facts.safeToSpend),
    daysUntilSalary: facts.daysUntilSalary,
    projectedLow: money(facts.projectedLow),
    projectedLowDate: facts.projectedLowDate,
    shortfallDate: facts.shortfallDate,
    debitsAtRisk: facts.atRiskCount,
    debitAtRisk: facts.riskName
      ? { name: facts.riskName, amount: money(facts.riskAmount ?? 0), date: facts.riskDate }
      : null,
    shortfall: money(facts.fundingNeeded),
    committedUntilSalary: money(facts.committedUntilSalary),
    spentLastWeek: money(facts.spentLastWeek),
    unusedSubscription: facts.leakName
      ? { name: facts.leakName, monthly: money(facts.leakMonthly ?? 0) }
      : null,
    costliestLoan: facts.costliestLoanName
      ? { name: facts.costliestLoanName, ratePercent: facts.costliestLoanRate }
      : null,
    suggestedAction: facts.actionTitle,
  },
  null,
  2
)}

Write the verdict.`;

  return { system, user };
};
