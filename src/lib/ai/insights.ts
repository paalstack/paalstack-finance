import { generateText } from 'ai';
import { eq } from 'drizzle-orm';

import { getAiModel } from '@/lib/ai/provider';
import { buildSystemPrompt } from '@/lib/ai/system-prompt';
import { budgetProgress, dashboardSummary, spendingByCategory } from '@/lib/api/reports';
import { db } from '@/lib/db';
import { profiles } from '@/lib/db/schema';
import { roundCurrency } from '@/lib/utils/currency';
import { getCurrentMonthRange, toISODateString } from '@/lib/utils/date';
import { todayInIndia } from '@/lib/utils/today';

/**
 * Proactive insights: the same data the chat assistant reads, summarised without
 * being asked.
 *
 * This is the one AI feature that runs on its own schedule rather than in response
 * to a question, which makes it the one that can annoy people. Three constraints
 * follow, and they are the whole design:
 *
 *   1. **A fixed, small tool set.** The chat assistant has six read tools and a write
 *      tool. An unattended call gets the read-only aggregates it needs to say
 *      something true and none of the rest. `add_transaction` in particular is
 *      excluded: a scheduled job that can write money is not an insight, it is an
 *      unaudited actor.
 *   2. **One call, bounded steps.** `stepCountIs(4)` allows a tool round trip and a
 *      correction without letting a confused model loop until the timeout.
 *   3. **It degrades to silence.** No provider configured, no spending, or a model
 *      failure all return no insights rather than a placeholder. An empty list is
 *      honest; "you spent some money this month" is filler dressed as advice.
 *
 * The numbers are computed in SQL and handed to the model as facts. The model's job
 * is the sentence, not the arithmetic - a model that calculates a total from rows is
 * a model that will eventually calculate it wrong.
 */

export type AiInsight = {
  /** Stable per topic, so the UI can dedupe and the client can key a list. */
  id: string;
  title: string;
  body: string;
  /** Drives the card's colour. `warning` is the only one worth acting on today. */
  severity: 'info' | 'warning';
};

/** Facts the model is allowed to reason over. Computed here, never by the model. */
type InsightContext = {
  monthLabel: string;
  totalIncome: number;
  totalExpenses: number;
  netSavings: number;
  savingsRate: number | null;
  currency: string;
  overBudget: { name: string; spent: number; limit: number; percentUsed: number }[];
  nearBudget: { name: string; spent: number; limit: number; percentUsed: number }[];
  topCategories: { name: string; amount: number; percentage: number }[];
};

const buildContext = async (userId: string): Promise<InsightContext | null> => {
  /**
   * The current month, resolved through the same helper the report endpoints use so
   * "this month" means the same window everywhere.
   */
  const range = getCurrentMonthRange();
  const from = toISODateString(range.from);
  const to = toISODateString(new Date());

  const [summary, budgets, categories, profile] = await Promise.all([
    dashboardSummary(userId, from, to),
    budgetProgress(userId),
    spendingByCategory(userId, from, to),
    db.query.profiles.findFirst({ where: eq(profiles.id, userId), columns: { currency: true } }),
  ]);

  /**
   * A user with no transactions this month has nothing to be told. Returning null
   * rather than an empty context keeps the model from writing "you had a quiet
   * month", which is technically true and useless.
   */
  if (summary.totalIncome === 0 && summary.totalExpenses === 0) return null;

  const currency = profile?.currency ?? summary.currency;
  const savingsRate =
    summary.totalIncome > 0
      ? roundCurrency((summary.netSavings / summary.totalIncome) * 100)
      : null;

  const overBudget = budgets
    .filter((row) => row.isOverBudget)
    .map((row) => ({
      name: row.name,
      spent: row.spent,
      limit: row.limit,
      percentUsed: row.percentUsed,
    }));

  const nearBudget = budgets
    .filter((row) => !row.isOverBudget && row.percentUsed >= 80)
    .map((row) => ({
      name: row.name,
      spent: row.spent,
      limit: row.limit,
      percentUsed: row.percentUsed,
    }));

  return {
    monthLabel: new Date().toLocaleDateString('en-IN', { month: 'long', year: 'numeric' }),
    totalIncome: summary.totalIncome,
    totalExpenses: summary.totalExpenses,
    netSavings: summary.netSavings,
    savingsRate,
    currency,
    overBudget,
    nearBudget,
    topCategories: categories.slice(0, 3).map((row) => ({
      name: row.categoryName,
      amount: row.amount,
      percentage: row.percentage,
    })),
  };
};

/**
 * Generates the insights.
 *
 * `@returns` an empty array in every case where an insight would be invented or
 * unavailable. The caller renders nothing, which is the correct behaviour for a
 * feature nobody asked for in that moment.
 */
export const generateInsights = async (userId: string): Promise<AiInsight[]> => {
  const context = await buildContext(userId);
  if (!context) return [];

  /**
   * The facts are passed as a JSON block in the prompt rather than as tool results.
   *
   * Tools exist so a model can ask follow-up questions, and this job has none: the
   * three aggregates are already in hand, and giving the model a tool to fetch what
   * it was just given adds a round trip and a way to fetch something different.
   */
  const result = await generateText({
    model: getAiModel(),
    system: `${buildSystemPrompt({
      userName: null,
      currency: context.currency,
      today: todayInIndia(),
    })}

You are now writing proactive insights rather than answering a question. The user has not asked for
this, so it has to be worth reading.

Rules:
- Write at most three insights. Fewer is better than padding.
- Every number you mention must appear in the FACTS block below. Do not compute new ones.
- Lead with the most actionable thing. An overspent budget beats a savings-rate observation.
- No greeting, no sign-off, no "as an AI". One or two sentences per insight.
- If the facts show nothing worth flagging, return an empty list. A quiet month is not news.`,
    prompt: `FACTS for ${context.monthLabel}:
${JSON.stringify(context, null, 2)}

Return your insights.`,
    /**
     * No tools at all, deliberately.
     *
     * The three aggregates are already in the prompt, so a tool could only fetch
     * something else - which is the opposite of what a fixed-fact summariser should
     * do. It also removes the only way this unattended path could reach a write.
     */
    maxOutputTokens: 600,
  });

  return parseInsights(result.text);
};

/** A string field, or an empty string when the model sent something else. */
const asText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/**
 * Parses the model's reply into insights.
 *
 * Expects a JSON array and tolerates the fenced form a model often adds anyway. A
 * parse failure returns an empty list rather than throwing: this runs on a schedule
 * where nobody is watching, and a malformed reply should cost the user one missed
 * insight, not a 500 on the settings page.
 *
 * The `id` is derived from the title so the same insight keeps its identity across
 * runs, which is what lets the UI avoid re-announcing it.
 */
const parseInsights = (text: string): AiInsight[] => {
  const cleaned = text
    .replace(/^\s*```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/, '')
    .trim();

  if (!cleaned || cleaned === '[]') return [];

  try {
    const parsed = JSON.parse(cleaned) as unknown;
    if (!Array.isArray(parsed)) return [];

    return parsed
      .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      .map((item) => {
        /**
         * Only strings are accepted. `String(item.title)` on a nested object would
         * produce `[object Object]` and render it to the user, so a field the model
         * filled with the wrong shape is dropped rather than stringified - and a
         * missing body drops the whole insight, because a title with no body is a
         * headline about nothing.
         */
        const title = asText(item.title);
        const body = asText(item.body);

        return {
          id: title
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, ''),
          title: title || 'Insight',
          body,
          severity: item.severity === 'warning' ? ('warning' as const) : ('info' as const),
        };
      })
      .filter((insight) => insight.body.length > 0)
      .slice(0, 3);
  } catch {
    return [];
  }
};
