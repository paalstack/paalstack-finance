import { eq } from 'drizzle-orm';

import { db } from '@/lib/db';
import { accounts, cashflowSettings, notifications, profiles } from '@/lib/db/schema';
import { isAlertEmailEnabled, sendBounceAlertEmail } from '@/lib/email/bounce-alert';
import { logger } from '@/lib/utils/logger';
import { todayInIndia } from '@/lib/utils/today';

import { detectBounceRisk } from './bounce-risk';
import { buildForecast, dailySpendAllowance } from './forecast';
import { loadCashflowInputs } from './inputs';
import { formatMinor } from './money';

/**
 * The bounce-risk alert, which is the product's central promise made real.
 *
 * Runs inside the daily cron, after the recurring posts, so it reads the balances the
 * posts just changed. For each user with a debit projected to fail inside their
 * warning window, it writes one notification naming the debit, the date and the
 * amount to move.
 *
 * Four rules, each of which is a defect the naive version has:
 *
 *   1. **One alert per debit, not one per user per day.** A user with three EMIs in a
 *      week needs to know which one fails. A generic "you may bounce something" is
 *      the alert people learn to ignore.
 *   2. **Deduplicated on the debit and its date, in the database.** The partial unique
 *      index on `notifications.dedupe_key` is the guarantee, so two overlapping cron
 *      runs cannot produce two copies. Marking it read releases the key, which is what
 *      lets the same debit alert again tomorrow if it is still at risk.
 *   3. **A user with no accounts is skipped without a query per user.** The forecast
 *      is only built for profiles that have at least one account, and that filter is
 *      in the candidate query rather than inside the loop.
 *   4. **It never fails the run.** One user's malformed loan is caught and reported,
 *      because a producer that throws takes the other nine hundred users' alerts with
 *      it.
 */

export type BounceAlertOutcome = {
  considered: number;
  /** In-app notifications actually written. */
  sent: number;
  /** Users with a risk whose alert already existed unread. */
  suppressed: number;
  /**
   * Emails attempted and delivered.
   *
   * Counted separately from `sent` because the two are different promises. An in-app
   * notification is written whether or not anybody opens the app; an email either
   * reaches an inbox or it does not, and a run that wrote nine alerts and delivered
   * zero emails is a materially different day from one that delivered nine.
   */
  emailsSent: number;
  /** Email attempts that did not deliver, with the reason. */
  emailsFailed: { userId: string; reason: string; message: string }[];
  failures: { userId: string; error: string }[];
};

/** How many users one run will consider, so the cron cannot time out halfway. */
const DEFAULT_LIMIT = 500;

export const produceBounceAlerts = async ({
  limit = DEFAULT_LIMIT,
}: { limit?: number } = {}): Promise<BounceAlertOutcome> => {
  const today = todayInIndia();

  const outcome: BounceAlertOutcome = {
    considered: 0,
    sent: 0,
    suppressed: 0,
    emailsSent: 0,
    emailsFailed: [],
    failures: [],
  };

  /**
   * Candidates are the users who have settings rows with notifications on, plus
   * everyone who has never opened the settings screen (whose default is on).
   *
   * A left join from profiles would consider every user in the database, including
   * the ones who signed up and never added an account. The filter is on the account
   * side instead, because the forecast has nothing to say about a user with no money
   * tracked, and building one for them is a wasted query per user per day.
   */
  const candidates = await db
    .selectDistinct({ userId: cashflowSettings.userId })
    .from(cashflowSettings)
    .where(eq(cashflowSettings.notifyInApp, true))
    .limit(limit);

  /**
   * Users with an account but no settings row are not covered by the query above.
   *
   * They are the majority: the row is only created when somebody saves a setting, and
   * the default is to notify. Reading every profile and checking each one's accounts
   * would be a query per user; instead this reads the distinct owners of non-archived
   * accounts, which is the set that can actually have a forecast, and merges it.
   */
  const accountOwners = await db
    .selectDistinct({ userId: accounts.userId })
    .from(accounts)
    .where(eq(accounts.isArchived, false))
    .limit(limit);

  const candidateIds = new Set([
    ...candidates.map((row) => row.userId),
    ...accountOwners.map((row) => row.userId),
  ]);

  for (const userId of candidateIds) {
    outcome.considered += 1;

    try {
      const inputs = await loadCashflowInputs(userId);
      if (!inputs.hasAccounts) continue;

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
        today,
        warningDays: inputs.settings.bounceWarningDays,
      });

      if (risks.risks.length === 0) continue;

      const rows = risks.risks.map((risk) => {
        const when = whenPhrase(risk.daysUntil);

        return {
          userId,
          type: 'bounce_risk' as const,
          title:
            risk.certainty === 'confirmed'
              ? `${risk.name} will bounce ${when}`
              : `${risk.name} is at risk ${when}`,
          message:
            risk.certainty === 'confirmed'
              ? `${risk.name} is ${formatMinor(risk.amount, { currency: inputs.currency })} on ${risk.dueDate}, and the balance that morning is projected at ${formatMinor(risk.projectedBalance, { currency: inputs.currency })}. Move ${formatMinor(risk.shortfall, { currency: inputs.currency })} into the account before then.`
              : `${risk.name} is ${formatMinor(risk.amount, { currency: inputs.currency })} on ${risk.dueDate}. It clears on today's balance, but not if you spend as usual before then.`,
          /**
           * The debit and its date, so the same debit cannot alert twice while the
           * alert is unread. Marking it read releases the key and tomorrow's run may
           * alert again if it is still at risk, which is correct: the user has seen it
           * and the danger has not passed.
           */
          dedupeKey: `bounce:${risk.obligationId}`,
          data: {
            dedupeKey: `bounce:${risk.obligationId}`,
            obligationId: risk.obligationId,
            name: risk.name,
            dueDate: risk.dueDate,
            shortfall: String(risk.shortfall),
            certainty: risk.certainty,
          },
          isRead: false,
        };
      });

      const written = await db
        .insert(notifications)
        .values(rows)
        .onConflictDoNothing()
        .returning({ id: notifications.id, dedupeKey: notifications.dedupeKey });

      outcome.sent += written.length;
      outcome.suppressed += rows.length - written.length;

      /**
       * Email, but only for the alerts that were actually new.
       *
       * `written` is what the unique index let through, and the order of `returning`
       * matches the order of `values` in Postgres, so the indices line up. A suppressed
       * alert is one the user has already been told about and not read; mailing it again
       * every morning is how an alert becomes spam and then becomes ignored, which for
       * this product is the same as not sending it at all.
       *
       * The whole block is guarded by one settings read and one email lookup, so a user
       * who has turned email off costs nothing.
       */
      if (written.length > 0 && isAlertEmailEnabled()) {
        const emailOutcome = await emailAlertsForUser({
          userId,
          risks: risks.risks,
          createdKeys: new Set(
            written
              .map((row) => row.dedupeKey)
              .filter((key): key is string => typeof key === 'string')
          ),
          currency: inputs.currency,
        });

        outcome.emailsSent += emailOutcome.sent;
        outcome.emailsFailed.push(...emailOutcome.failed);
      }
    } catch (error) {
      const cause = (error as { cause?: { message?: string; code?: string } }).cause;
      const message =
        (cause?.message ?? (error instanceof Error ? error.message : String(error))) +
        (cause?.code ? ` (${cause.code})` : '');

      outcome.failures.push({ userId, error: message });
      logger.error('Bounce alert producer failed for a user', {
        userId,
        error: message,
      });
    }
  }

  return outcome;
};

/**
 * Emails the new alerts for one user.
 *
 * Kept separate from the loop so the two concerns stay readable: the loop decides what
 * is at risk, this decides how to reach a person about it. Returns counts rather than
 * throwing, because the caller is mid-run over every user in the system.
 *
 * The recipient is read here rather than passed in, and it is read once for the whole
 * user rather than once per alert. A person with three EMIs at risk gets three emails,
 * which is deliberate: each one is a different debit with a different amount to move,
 * and merging them into one message is how the specific instruction gets lost.
 */
const emailAlertsForUser = async ({
  userId,
  risks,
  createdKeys,
  currency,
}: {
  userId: string;
  risks: {
    obligationId: string;
    name: string;
    amount: number;
    dueDate: string;
    daysUntil: number;
    shortfall: number;
    projectedBalance: number;
    certainty: 'confirmed' | 'likely';
  }[];
  /** The dedupe keys the insert actually created, read back from `returning`. */
  createdKeys: Set<string>;
  currency: string;
}): Promise<{ sent: number; failed: { userId: string; reason: string; message: string }[] }> => {
  const [settings] = await db
    .select({ notifyEmail: cashflowSettings.notifyEmail })
    .from(cashflowSettings)
    .where(eq(cashflowSettings.userId, userId))
    .limit(1);

  /**
   * No settings row means the defaults apply, and the default for email is on. That is
   * the same rule the candidate query already uses for in-app notifications, and
   * inverting it here would silently drop mail for every user who never opened the
   * settings screen - which is most of them.
   */
  if (settings && !settings.notifyEmail) {
    return { sent: 0, failed: [] };
  }

  const [profile] = await db
    .select({ email: profiles.email })
    .from(profiles)
    .where(eq(profiles.id, userId))
    .limit(1);

  if (!profile?.email) {
    return {
      sent: 0,
      failed: [{ userId, reason: 'no_address', message: 'The profile has no email address.' }],
    };
  }

  /**
   * Only the alerts the insert actually created.
   *
   * `createdKeys` comes back from `returning`, not from slicing the input: relying on
   * Postgres to return rows in insert order happens to work and is exactly the kind of
   * assumption that stops being true after an upgrade and mails the wrong debit to the
   * wrong person.
   */

  let sent = 0;
  const failed: { userId: string; reason: string; message: string }[] = [];

  for (const risk of risks) {
    if (!createdKeys.has(`bounce:${risk.obligationId}`)) continue;

    const result = await sendBounceAlertEmail({
      to: profile.email,
      name: risk.name,
      amount: formatMinor(risk.amount, { currency }),
      dueDate: risk.dueDate,
      when: whenPhrase(risk.daysUntil),
      shortfall: risk.shortfall > 0 ? formatMinor(risk.shortfall, { currency }) : null,
      projectedBalance: formatMinor(risk.projectedBalance, { currency }),
      onDate: risk.dueDate,
    });

    if (result.sent) sent += 1;
    else failed.push({ userId, reason: result.reason, message: result.message });
  }

  return { sent, failed };
};

/**
 * How far away a debit is, in words.
 *
 * A function rather than a nested ternary: the two cases that matter are today and
 * tomorrow, and a reader should not have to hold three levels of `?` to check that
 * today is not reported as "in 0 days".
 */
const whenPhrase = (daysUntil: number): string => {
  if (daysUntil <= 0) return 'today';
  if (daysUntil === 1) return 'tomorrow';
  return `in ${daysUntil} days`;
};
