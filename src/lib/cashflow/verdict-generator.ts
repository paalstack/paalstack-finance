import { generateText } from 'ai';
import { and, eq } from 'drizzle-orm';

import { getAiModel, isAiEnabled } from '@/lib/ai/provider';
import { db } from '@/lib/db';
import { cashflowSettings, profiles, weeklyVerdicts } from '@/lib/db/schema';
import { logger } from '@/lib/utils/logger';

import { detectBounceRisk } from './bounce-risk';
import { buildForecast, dailySpendAllowance, daysBetween } from './forecast';
import { getCashflowSettings, loadCashflowInputs } from './inputs';
import { loadLeakAudit } from './leak-query';
import { add, type Minor } from './money';
import { chooseNextAction } from './next-action';
import {
  acceptVerdict,
  buildVerdictFacts,
  buildVerdictPrompt,
  deterministicVerdict,
  type GeneratedVerdict,
  type VerdictFacts,
  type VerdictLanguage,
} from './verdict';

/**
 * Generates one weekly verdict per user and stores it.
 *
 * The order here is the whole safety argument, and it is not negotiable:
 *
 *   1. The ledger runs first. Forecast, risks, action, leak audit, all computed by
 *      the tested modules.
 *   2. Those numbers become `VerdictFacts`. Nothing else may enter.
 *   3. The model is asked for sentences about that block, and its reply is scanned
 *      for numbers that are not in it.
 *   4. A failure at any point writes the deterministic text instead.
 *
 * The consequence is that the row in `weekly_verdicts` is always readable and never
 * contains a number the ledger did not produce. `generated_by` records which path
 * ran, so the ratio of `model` to `deterministic` rows is the metric that tells you
 * whether the prompt is any good.
 *
 * One verdict per user per week per language, enforced by the unique index as well
 * as by the check below. The check is the fast path and the index is the guarantee:
 * the cron can overlap itself, and two verdicts for the same week would be two AI
 * calls and two cards saying different things.
 */

export type VerdictRunResult = {
  userId: string;
  weekStart: string;
  language: string;
  /** True when a row already existed and nothing was generated. */
  skipped: boolean;
  /** The row that is now in the database, or null when the write failed. */
  verdict: GeneratedVerdict | null;
  /** Set when the run could not produce a verdict at all. */
  error: string | null;
};

/** The Monday of the week `today` falls in, as `YYYY-MM-DD`. */
export const weekStartFor = (today: string): string => {
  const date = new Date(`${today}T00:00:00Z`);
  /** `getUTCDay` is 0 for Sunday, and the week is taken to start on Monday. */
  const offset = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - offset);
  return date.toISOString().slice(0, 10);
};

/**
 * The user's verdict language, or English.
 *
 * Read through the settings row rather than the profile, because the verdict is the
 * one place the choice is made and a second source would eventually disagree.
 */
const verdictLanguage = (value: string): VerdictLanguage => (value === 'ta' ? 'ta' : 'en');

/**
 * Everything the verdict needs, computed once.
 *
 * Returns null when the user has no accounts: a verdict about somebody who has not
 * entered a single account would be a paragraph about zero, which is worse than no
 * paragraph.
 */
const buildFacts = async (
  userId: string
): Promise<{ facts: VerdictFacts; today: string } | null> => {
  const inputs = await loadCashflowInputs(userId);
  if (!inputs.hasAccounts) return null;

  const settings = await getCashflowSettings(userId);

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
    safetyBuffer: settings.safetyBuffer,
    salaryDay: settings.salaryDay,
    horizonDays: settings.forecastHorizonDays,
  });

  const risks = detectBounceRisk({
    forecast,
    today: inputs.today,
    warningDays: settings.bounceWarningDays,
  });

  const leak = await loadLeakAudit(userId, inputs.today);

  const action = chooseNextAction({
    currency: inputs.currency,
    forecast,
    risks,
    safeToSpend: forecast.safeToSpend,
    spentToday: inputs.spentToday,
    leak: leak.biggest ? { name: leak.biggest.name, amount: leak.biggest.monthlyEquivalent } : null,
  });

  /**
   * The last seven days of spending, summed from the same map the allowance uses.
   *
   * Not a fresh query: the window is already in memory and a second read would be a
   * second chance to disagree with the number the allowance was built from.
   */
  let spentLastWeek: Minor = 0;
  for (let i = 0; i < 7; i += 1) {
    const date = new Date(`${inputs.today}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() - i);
    spentLastWeek = add(spentLastWeek, inputs.spendByDay.get(date.toISOString().slice(0, 10)) ?? 0);
  }

  /**
   * The costliest open loan, which is the one a prepayment should target.
   *
   * Read from the obligations the forecast already built, not from a loan query: the
   * rate is on the loan row, but the name and amount the verdict would mention are
   * the ones the user sees on the calendar.
   */
  const costliestLoan = await loadCostliestLoan(userId);

  const facts = buildVerdictFacts({
    currency: inputs.currency,
    today: inputs.today,
    weekStart: weekStartFor(inputs.today),
    forecast,
    risks,
    action,
    spentLastWeek,
    leak: leak.biggest ? { name: leak.biggest.name, amount: leak.biggest.monthlyEquivalent } : null,
    costliestLoan,
  });

  return { facts, today: inputs.today };
};

/**
 * The highest-rate active loan, for the prepayment line.
 *
 * A small dedicated query rather than reusing the obligations: the obligations carry
 * an amount and a date, and the rate - which is the whole reason a loan is the
 * prepay target - is not on them.
 */
const loadCostliestLoan = async (
  userId: string
): Promise<{ name: string; annualRate: number } | null> => {
  const rows = await db.query.loans.findMany({
    where: (loans, { and, eq }) => and(eq(loans.userId, userId), eq(loans.status, 'active')),
    columns: { lender: true, interestRate: true, remainingBalance: true },
  });

  const open = rows.filter((row) => Number(row.remainingBalance) > 0);
  if (open.length === 0) return null;

  const ranked = [...open].sort((a, b) => Number(b.interestRate) - Number(a.interestRate));
  const top = ranked[0];
  if (!top) return null;

  return { name: top.lender, annualRate: Number(top.interestRate) };
};

/**
 * Asks the model for the sentences, and accepts them only if the guardrail passes.
 *
 * A model failure is not a verdict failure. `generateText` throwing, returning
 * prose instead of JSON, or returning JSON with the wrong shape all land on the
 * deterministic text with the reason recorded, because the user asked for a verdict
 * and a working one beats a spinner.
 */
const writeWithModel = async ({
  facts,
  language,
}: {
  facts: VerdictFacts;
  language: VerdictLanguage;
}): Promise<GeneratedVerdict> => {
  if (!isAiEnabled()) return deterministicVerdict(facts);

  const prompt = buildVerdictPrompt({ facts, language });

  try {
    const result = await generateText({
      model: getAiModel(),
      system: prompt.system,
      prompt: prompt.user,
      /**
       * Bounded, because this runs on a schedule and a model that rambles costs
       * money nobody is watching. Three sentences fit comfortably in 400 tokens.
       */
      maxOutputTokens: 400,
    });

    return acceptVerdict({ facts, candidate: parseVerdictJson(result.text) });
  } catch (error) {
    logger.error('Verdict model call failed, using deterministic text', {
      error: error instanceof Error ? error.message : String(error),
    });

    return {
      ...deterministicVerdict(facts),
      rejection: 'model call failed',
    };
  }
};

/**
 * Extracts the verdict object from a model reply.
 *
 * Tolerates the fenced block a model adds anyway, and the case where it wraps the
 * JSON in a sentence. Returns null rather than throwing: a malformed reply is a
 * fallback, not a crash.
 */
export const parseVerdictJson = (
  text: string
): { headline: string; body: string; nextAction?: string | null } | null => {
  const cleaned = text
    .replace(/^\s*```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/, '')
    .trim();

  if (!cleaned) return null;

  /**
   * The first object in the string, when the model wrapped it in prose. A greedy
   * match would swallow everything between the first brace and the last, which is
   * wrong when the reply contains two objects; the non-greedy one takes the first.
   */
  const candidate = cleaned.startsWith('{') ? cleaned : (/\{[\s\S]*?\}/.exec(cleaned)?.[0] ?? '');

  if (!candidate) return null;

  try {
    const parsed = JSON.parse(candidate) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return null;

    const record = parsed as Record<string, unknown>;
    const headline = typeof record.headline === 'string' ? record.headline.trim() : '';
    const body = typeof record.body === 'string' ? record.body.trim() : '';

    /** A headline with no body is a headline about nothing. */
    if (!headline || !body) return null;

    return {
      headline,
      body,
      nextAction: typeof record.nextAction === 'string' ? record.nextAction.trim() : null,
    };
  } catch {
    return null;
  }
};

/**
 * Generates and stores this week's verdict for one user.
 *
 * `force` exists for the settings screen's "regenerate" button. The cron never
 * passes it, so a scheduled run is idempotent and a manual one is a deliberate
 * second call.
 */
export const generateWeeklyVerdict = async (
  userId: string,
  { force = false }: { force?: boolean } = {}
): Promise<VerdictRunResult> => {
  const built = await buildFacts(userId);

  if (!built) {
    return {
      userId,
      weekStart: weekStartFor(new Date().toISOString().slice(0, 10)),
      language: 'en',
      skipped: true,
      verdict: null,
      error: 'No accounts to build a verdict from',
    };
  }

  const { facts, today } = built;
  const settings = await getCashflowSettings(userId);
  const language = verdictLanguage(settings.verdictLanguage);

  const result: VerdictRunResult = {
    userId,
    weekStart: facts.weekStart,
    language,
    skipped: false,
    verdict: null,
    error: null,
  };

  const existing = await db.query.weeklyVerdicts.findFirst({
    where: and(
      eq(weeklyVerdicts.userId, userId),
      eq(weeklyVerdicts.weekStart, facts.weekStart),
      eq(weeklyVerdicts.language, language)
    ),
  });

  if (existing && !force) {
    return { ...result, skipped: true };
  }

  const verdict = await writeWithModel({ facts, language });
  result.verdict = verdict;

  try {
    const values = {
      userId,
      weekStart: facts.weekStart,
      language,
      headline: verdict.headline,
      body: verdict.body,
      nextAction: verdict.nextAction,
      severity: verdict.severity,
      facts: facts as unknown as Record<string, unknown>,
      model: isAiEnabled() ? (process.env.AI_MODEL ?? null) : null,
      generatedBy: verdict.generatedBy,
      updatedAt: new Date(),
    };

    if (existing) {
      await db.update(weeklyVerdicts).set(values).where(eq(weeklyVerdicts.id, existing.id));
    } else {
      await db.insert(weeklyVerdicts).values(values).onConflictDoNothing();
    }
  } catch (error) {
    /**
     * The verdict was produced and the write failed. Reported rather than swallowed,
     * because a cron that generates every week and stores nothing looks identical to
     * one that is working from the log's point of view.
     */
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Could not store the weekly verdict', { userId, error: message });
    result.error = message;
  }

  /** The number of days the verdict covers, which the delivery copy needs. */
  if (verdict.severity === 'risk' && facts.shortfallDate) {
    logger.info('Verdict flagged a shortfall', {
      userId,
      today,
      shortfallDate: facts.shortfallDate,
      daysUntil: daysBetween(today, facts.shortfallDate),
    });
  }

  return result;
};

/**
 * Generates the verdict for every user who has the feature enabled.
 *
 * Bounded by `limit` users per run for the same reason the notification producers
 * are: a cron that reads every user in the database is fine at ten and a timeout at
 * ten thousand. A failure on one user is recorded and the run continues, because one
 * bad loan row must not silence everybody else's Monday message.
 */
export const generateWeeklyVerdicts = async ({ limit = 200 }: { limit?: number } = {}): Promise<{
  considered: number;
  generated: number;
  skipped: number;
  failures: { userId: string; error: string }[];
}> => {
  /**
   * Candidates come from `profiles` left-joined to the settings row, not from the
   * settings table.
   *
   * An inner join would silently exclude every user who has never opened the
   * settings screen, which is most of them, and the default for the feature is on.
   * The left join keeps them, with a null settings row that reads as "use the
   * defaults".
   */
  const candidates = await db
    .select({
      userId: profiles.id,
      weeklyVerdictEnabled: cashflowSettings.weeklyVerdictEnabled,
    })
    .from(profiles)
    .leftJoin(cashflowSettings, eq(cashflowSettings.userId, profiles.id))
    .limit(limit);

  const outcome = {
    considered: candidates.length,
    generated: 0,
    skipped: 0,
    failures: [] as { userId: string; error: string }[],
  };

  for (const candidate of candidates) {
    /** Null settings means the default, which is enabled. */
    if (candidate.weeklyVerdictEnabled === false) {
      outcome.skipped += 1;
      continue;
    }

    try {
      const result = await generateWeeklyVerdict(candidate.userId);

      if (result.skipped) outcome.skipped += 1;
      else if (result.verdict) outcome.generated += 1;
      else outcome.failures.push({ userId: candidate.userId, error: result.error ?? 'no verdict' });
    } catch (error) {
      /**
       * One user's bad data must not stop the run. A profile whose loan row has a
       * null rate should cost that user their verdict, not everybody else's.
       */
      outcome.failures.push({
        userId: candidate.userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return outcome;
};
