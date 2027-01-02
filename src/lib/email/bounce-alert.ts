import { Resend } from 'resend';

import { env } from '@/lib/env';
import { logger } from '@/lib/utils/logger';

/**
 * Email for the one thing that cannot wait for the user to open the app.
 *
 * The existing invite email is a link somebody clicks when they feel like it. This is
 * the opposite: a debit is going to bounce in three days and the person is not looking
 * at the screen. It is plain text with one number and one instruction, because an alert
 * that needs to be read on a phone in a queue has no room for a card layout.
 *
 * Deliberately not shared with the invite sender. The invite builder throws on a
 * missing key, which is right for a signup flow where the user is waiting. This one
 * returns a result instead, because a failed alert must never fail the cron run that
 * produced nine hundred other alerts. `configured: false` is a fact the caller reports,
 * not an exception it has to catch.
 */

export type BounceAlertEmail = {
  to: string;
  /** The debit's name, e.g. "HDFC home loan EMI". */
  name: string;
  /** Already formatted for display, e.g. "₹18,500". */
  amount: string;
  dueDate: string;
  /** "today", "tomorrow", "in 3 days". */
  when: string;
  /** Already formatted. Present only when the debit is projected to fail. */
  shortfall: string | null;
  /** Already formatted, for the confirmed case. */
  projectedBalance: string | null;
  /** `YYYY-MM-DD` of the morning the money is not there. */
  onDate: string;
};

export type EmailSendResult =
  | { sent: true; id: string | null }
  | { sent: false; reason: 'not_configured' | 'rejected' | 'error'; message: string };

export const isAlertEmailEnabled = (): boolean => Boolean(env.RESEND_API_KEY);

const buildSubject = (alert: BounceAlertEmail): string => {
  /**
   * The subject is the alert.
   *
   * A phone shows about forty characters, so the debit and the day go first and the
   * app name is dropped. "PaalMoney: a debit may bounce" tells the reader nothing and
   * is exactly the subject people swipe away.
   */
  const urgency = alert.shortfall ? 'will bounce' : 'may bounce';
  return `${alert.name} ${urgency} ${alert.when}`;
};

const buildText = (alert: BounceAlertEmail): string => {
  const lines = [`${alert.name} is ${alert.amount} on ${alert.dueDate}.`, ''];

  if (alert.shortfall) {
    lines.push(
      `The balance on the morning of ${alert.onDate} is projected at ${alert.projectedBalance ?? 'less than the debit'}.`,
      `You are short by ${alert.shortfall}.`,
      '',
      'Move that amount into the account before the debit is taken. A bounced EMI or card payment costs a late fee and a mark on your credit record that takes years to clear.'
    );
  } else {
    lines.push(
      'It clears on today\u2019s balance, but not if you spend as usual before then.',
      '',
      'Either hold back on spending, or move money in before the debit is taken.'
    );
  }

  lines.push(
    '',
    'This is a projection from the money PaalMoney has recorded. If you have spent something it does not know about, open the app and add it so the next forecast is right.',
    '',
    'PaalMoney'
  );

  return lines.join('\n');
};

/**
 * Sends one bounce alert.
 *
 * Never throws. The caller is a loop over every user in the system, and one bad
 * address must not stop the rest. The result says what happened so the cron can count
 * it, and the message is logged rather than swallowed.
 */
export const sendBounceAlertEmail = async (alert: BounceAlertEmail): Promise<EmailSendResult> => {
  if (!env.RESEND_API_KEY) {
    return {
      sent: false,
      reason: 'not_configured',
      message: 'RESEND_API_KEY is not set, so no alert email was sent.',
    };
  }

  try {
    const resend = new Resend(env.RESEND_API_KEY);

    const { data, error } = await resend.emails.send({
      from: env.RESEND_FROM_EMAIL,
      to: alert.to,
      subject: buildSubject(alert),
      text: buildText(alert),
    });

    if (error) {
      /**
       * A rejected address is not a bug and not retryable. Counted separately so the
       * cron's numbers do not look like an outage when they are a typo.
       */
      const rejected = /invalid|not valid|suppress|bounce/i.test(error.message);
      logger.warn('Bounce alert email was rejected', { reason: error.message, rejected });
      return { sent: false, reason: rejected ? 'rejected' : 'error', message: error.message };
    }

    return { sent: true, id: data?.id ?? null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Bounce alert email threw', { error: message });
    return { sent: false, reason: 'error', message };
  }
};

export { buildSubject as buildBounceAlertSubject, buildText as buildBounceAlertText };
