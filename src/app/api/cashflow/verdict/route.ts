import { and, desc, eq } from 'drizzle-orm';

import { authenticateRequest } from '@/lib/api/auth';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { failure, handleRouteError, ok } from '@/lib/api/respond';
import { getCashflowSettings } from '@/lib/cashflow/inputs';
import { generateWeeklyVerdict, weekStartFor } from '@/lib/cashflow/verdict-generator';
import { db } from '@/lib/db';
import { weeklyVerdicts } from '@/lib/db/schema';
import { ERROR_CODES } from '@/lib/utils/error';
import { todayInIndia } from '@/lib/utils/today';

/**
 * GET /api/cashflow/verdict
 *
 * This week's verdict, generating it if the cron has not run yet.
 *
 * The generate-on-read is deliberate and bounded: it happens only when there is no
 * row for this week, so a user who opens the app on Monday morning before the cron
 * fires still sees a verdict, and every subsequent read is a plain select. Without
 * it the screen would be empty for up to a day after each week rolls over, which is
 * exactly when the user is looking.
 *
 * `?regenerate=true` forces a new call. It is rate-limited by the shared limiter on
 * the write bucket rather than the read bucket, because it spends money.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const url = new URL(request.url);
  const regenerate = url.searchParams.get('regenerate') === 'true';

  const limited = await enforceRateLimit(auth.user.id, regenerate ? 'write' : 'read');
  if (limited) return limited;

  try {
    const today = todayInIndia();
    const weekStart = weekStartFor(today);
    const settings = await getCashflowSettings(auth.user.id);

    if (!regenerate) {
      const existing = await db.query.weeklyVerdicts.findFirst({
        where: and(
          eq(weeklyVerdicts.userId, auth.user.id),
          eq(weeklyVerdicts.weekStart, weekStart),
          eq(weeklyVerdicts.language, settings.verdictLanguage)
        ),
      });

      if (existing) return ok(toWire(existing));
    }

    /**
     * No row yet, or a forced regeneration. The generator stores what it produces,
     * so the next read hits the fast path.
     */
    const result = await generateWeeklyVerdict(auth.user.id, { force: regenerate });

    if (!result.verdict) {
      /**
       * The user has no accounts. That is not an error, it is an empty state, and the
       * client is told so plainly rather than shown a verdict about zero.
       */
      return failure(
        409,
        ERROR_CODES.NO_DATA,
        result.error ?? 'There is not enough data to write a verdict yet.'
      );
    }

    const stored = await db.query.weeklyVerdicts.findFirst({
      where: and(
        eq(weeklyVerdicts.userId, auth.user.id),
        eq(weeklyVerdicts.weekStart, result.weekStart),
        eq(weeklyVerdicts.language, result.language)
      ),
      orderBy: desc(weeklyVerdicts.updatedAt),
    });

    return ok(
      stored
        ? toWire(stored)
        : {
            weekStart: result.weekStart,
            language: result.language,
            headline: result.verdict.headline,
            body: result.verdict.body,
            nextAction: result.verdict.nextAction,
            severity: result.verdict.severity,
            generatedBy: result.verdict.generatedBy,
            rejection: result.verdict.rejection,
            facts: null,
            createdAt: new Date().toISOString(),
          }
    );
  } catch (error) {
    return handleRouteError(error);
  }
};

/**
 * The row as the client sees it.
 *
 * `facts` goes over the wire on purpose: it is what lets the UI show the numbers the
 * sentence was built from, and what lets a support question be answered without
 * reading the database. It contains no personal text, only amounts and dates.
 */
const toWire = (row: typeof weeklyVerdicts.$inferSelect) => ({
  weekStart: row.weekStart,
  language: row.language,
  headline: row.headline,
  body: row.body,
  nextAction: row.nextAction,
  severity: row.severity,
  generatedBy: row.generatedBy,
  rejection: null,
  facts: row.facts,
  createdAt: row.createdAt.toISOString(),
});
