// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The bounce-alert email.
 *
 * Two things are worth testing and both are about restraint rather than delivery:
 *
 *   - An alert the database suppressed must not be mailed. A user who has already been
 *     told about a rent and has not read it should not get the same mail every morning
 *     until it becomes noise they ignore.
 *   - A failed send must never fail the run. The producer loops over every user in the
 *     system; one bad address taking down the rest would be the worst kind of bug.
 */

const sendMock = vi.fn();
vi.mock('resend', () => ({
  Resend: class {
    emails = { send: (...args: unknown[]) => sendMock(...args) };
  },
}));

const envMock = {
  RESEND_API_KEY: 're_test_key' as string | undefined,
  RESEND_FROM_EMAIL: 'PaalMoney <alerts@paalmoney.test>',
};

vi.mock('@/lib/env', () => ({ env: envMock }));

vi.mock('@/lib/utils/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const { sendBounceAlertEmail, buildBounceAlertSubject, isAlertEmailEnabled } =
  await import('./bounce-alert');

const alert = {
  to: 'owner@example.test',
  name: 'HDFC home loan EMI',
  amount: '₹18,500',
  dueDate: '2027-01-05',
  when: 'in 3 days',
  shortfall: '₹500',
  projectedBalance: '₹18,000',
  onDate: '2027-01-05',
};

describe('sendBounceAlertEmail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    envMock.RESEND_API_KEY = 're_test_key';
    sendMock.mockResolvedValue({ data: { id: 'email-1' }, error: null });
  });

  it('sends a plain-text alert with the number and the instruction', async () => {
    const result = await sendBounceAlertEmail(alert);

    expect(result.sent).toBe(true);

    const payload = sendMock.mock.calls[0]?.[0] as { text: string; subject: string };
    expect(payload.text).toContain('₹18,500');
    expect(payload.text).toContain('short by ₹500');
    expect(payload.text).toContain('Move that amount into the account');
  });

  it('puts the debit and the day in the subject, because that is all a phone shows', async () => {
    const subject = buildBounceAlertSubject(alert);

    expect(subject).toBe('HDFC home loan EMI will bounce in 3 days');
    expect(subject.length).toBeLessThanOrEqual(60);
  });

  it('says may bounce, not will bounce, when the debit is only likely', async () => {
    expect(buildBounceAlertSubject({ ...alert, shortfall: null })).toBe(
      'HDFC home loan EMI may bounce in 3 days'
    );
  });

  it('tells the reader the projection depends on what the app knows', async () => {
    await sendBounceAlertEmail(alert);

    const payload = sendMock.mock.calls[0]?.[0] as { text: string };
    // The app's own false-negative risk, stated in the message rather than hidden.
    expect(payload.text).toContain('If you have spent something it does not know about');
  });

  it('reports not-configured instead of throwing when there is no key', async () => {
    envMock.RESEND_API_KEY = undefined;

    const result = await sendBounceAlertEmail(alert);

    expect(result).toMatchObject({ sent: false, reason: 'not_configured' });
    expect(sendMock).not.toHaveBeenCalled();
    expect(isAlertEmailEnabled()).toBe(false);
  });

  it('counts a rejected address separately from an outage', async () => {
    sendMock.mockResolvedValue({
      data: null,
      error: { message: 'Invalid email address' },
    });

    const result = await sendBounceAlertEmail(alert);

    expect(result).toMatchObject({ sent: false, reason: 'rejected' });
  });

  it('returns an error result rather than throwing when the provider throws', async () => {
    sendMock.mockRejectedValue(new Error('network unreachable'));

    const result = await sendBounceAlertEmail(alert);

    // The producer loops over every user; a throw here would take the run down.
    expect(result).toMatchObject({ sent: false, reason: 'error' });
  });
});
