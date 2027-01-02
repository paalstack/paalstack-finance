// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The bounce-alert producer.
 *
 * This is the loop that runs every morning over every user with an account, and it is
 * the only thing in the product that can tell somebody their rent is about to bounce.
 * The tests here are about the restraint, not the arithmetic: the forecast and the risk
 * detection are already tested to the paisa elsewhere, and what can go wrong at this
 * level is sending twice, sending to the wrong person, or not sending at all.
 */

const loadInputsMock = vi.fn();
const insertMock = vi.fn();
const selectMock = vi.fn();
const sendEmailMock = vi.fn();

vi.mock('@/lib/cashflow/inputs', () => ({
  loadCashflowInputs: (...args: unknown[]) => loadInputsMock(...args),
}));

vi.mock('@/lib/email/bounce-alert', () => ({
  isAlertEmailEnabled: () => true,
  sendBounceAlertEmail: (...args: unknown[]) => sendEmailMock(...args),
}));

vi.mock('@/lib/db', () => {
  const selectChain = (): unknown => {
    const builder: Record<string, unknown> = {};
    builder.from = () => builder;
    builder.where = () => builder;
    builder.limit = () => Promise.resolve(selectMock());
    builder.then = (resolve: (value: unknown) => void, reject: (reason: unknown) => void) =>
      Promise.resolve(selectMock()).then(resolve, reject);
    return builder;
  };

  const db = {
    selectDistinct: () => selectChain(),
    select: () => selectChain(),
    insert: () => ({
      values: (rows: unknown[]) => ({
        onConflictDoNothing: () => ({
          returning: () => Promise.resolve(insertMock(rows)),
        }),
      }),
    }),
  };

  return { db };
});

vi.mock('@/lib/utils/today', () => ({ todayInIndia: () => '2027-01-02' }));

const { produceBounceAlerts } = await import('./bounce-alerts');

const USER_ID = '11111111-1111-4111-8111-111111111111';

/**
 * One user with one EMI three days out that the balance does not cover.
 *
 * `openingNoSpend` is what makes the risk `confirmed` rather than `likely`, and it is
 * set here so the alert is the strongest one the product can send.
 */
const inputsFor = (overrides: Record<string, unknown> = {}) => ({
  today: '2027-01-02',
  hasAccounts: true,
  currency: 'INR',
  startingBalance: 1_000_000,
  obligations: [
    {
      id: 'ob-emi',
      name: 'HDFC home loan EMI',
      kind: 'emi',
      amount: 1_850_000,
      currency: 'INR',
      dueDate: '2027-01-05',
      isPaid: false,
    },
  ],
  credits: [],
  spendByDay: new Map(),
  spentToday: 0,
  settings: {
    safetyBuffer: 0,
    lowBalanceThreshold: 0,
    salaryDay: 5,
    forecastHorizonDays: 30,
    bounceWarningDays: 3,
    notifyInApp: true,
    notifyEmail: true,
    notifyPush: false,
    weeklyVerdictEnabled: true,
    verdictLanguage: 'en',
  },
  ...overrides,
});

describe('produceBounceAlerts', () => {
  beforeEach(() => {
    /**
     * `mockReset`, not `clearAllMocks`.
     *
     * `clearAllMocks` only clears the call history; the `mockReturnValueOnce` queue
     * survives it. The first version of this file used it, and the leftover values from
     * one test were consumed by the next, so a test asserting "no address, no send" read
     * the previous test's address and passed for the wrong reason. A queued mock is
     * state, and state has to be reset.
     */
    selectMock.mockReset();
    insertMock.mockReset();
    sendEmailMock.mockReset();
    loadInputsMock.mockReset();
    sendEmailMock.mockResolvedValue({ sent: true, id: 'email-1' });
  });

  const setup = ({
    settingsRow = { notifyEmail: true },
    profileRow = { email: 'owner@example.test' },
    writtenKeys = ['bounce:ob-emi'],
  }: {
    /**
     * `null` is a case, not an absence: no settings row and no email address are two
     * states the producer has to handle differently, so the helper accepts them
     * explicitly rather than leaving the callers to cast.
     */
    settingsRow?: { notifyEmail: boolean } | null;
    profileRow?: { email: string | null } | null;
    writtenKeys?: string[];
  } = {}) => {
    // Select order: candidates, account owners, then per user: settings, profile.
    selectMock
      .mockReturnValueOnce(Promise.resolve([{ userId: USER_ID }]))
      .mockReturnValueOnce(Promise.resolve([]))
      .mockReturnValueOnce(Promise.resolve(settingsRow ? [settingsRow] : []))
      .mockReturnValueOnce(Promise.resolve(profileRow ? [profileRow] : []));

    insertMock.mockReturnValue(writtenKeys.map((key) => ({ id: `n-${key}`, dedupeKey: key })));
  };

  it('writes one notification naming the debit and mails the same debit once', async () => {
    setup();
    loadInputsMock.mockResolvedValue(inputsFor());

    const outcome = await produceBounceAlerts();

    expect(outcome.sent).toBe(1);
    expect(outcome.emailsSent).toBe(1);

    const rows = insertMock.mock.calls[0]?.[0] as { title: string; dedupeKey: string }[];
    expect(rows[0]?.title).toContain('HDFC home loan EMI');
    expect(rows[0]?.dedupeKey).toBe('bounce:ob-emi');

    const email = sendEmailMock.mock.calls[0]?.[0] as { to: string; name: string };
    expect(email.to).toBe('owner@example.test');
    expect(email.name).toBe('HDFC home loan EMI');
  });

  it('does not mail an alert the database suppressed', async () => {
    /**
     * The insert returned nothing, which is the unique index saying "this user has
     * already been told and has not read it". Mailing again every morning is how the
     * one alert that matters becomes the one alert people ignore.
     */
    setup({ writtenKeys: [] });
    loadInputsMock.mockResolvedValue(inputsFor());

    const outcome = await produceBounceAlerts();

    expect(outcome.sent).toBe(0);
    expect(outcome.suppressed).toBe(1);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('respects a user who turned email off', async () => {
    setup({ settingsRow: { notifyEmail: false } });
    loadInputsMock.mockResolvedValue(inputsFor());

    const outcome = await produceBounceAlerts();

    // The in-app alert is still written; only the email is suppressed.
    expect(outcome.sent).toBe(1);
    expect(outcome.emailsSent).toBe(0);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('treats a missing settings row as email-on, matching the documented default', async () => {
    setup({ settingsRow: null });
    loadInputsMock.mockResolvedValue(inputsFor());

    const outcome = await produceBounceAlerts();

    expect(outcome.emailsSent).toBe(1);
  });

  it('records a profile with no address rather than mailing an empty string', async () => {
    setup({ profileRow: { email: null } });
    loadInputsMock.mockResolvedValue(inputsFor());

    const outcome = await produceBounceAlerts();

    expect(outcome.emailsSent).toBe(0);
    expect(outcome.emailsFailed[0]?.reason).toBe('no_address');
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('keeps going when one send fails, and reports it', async () => {
    setup();
    loadInputsMock.mockResolvedValue(inputsFor());
    sendEmailMock.mockResolvedValue({
      sent: false,
      reason: 'error',
      message: 'network unreachable',
    });

    const outcome = await produceBounceAlerts();

    // The in-app alert landed, so the user is still told. Only the mail failed.
    expect(outcome.sent).toBe(1);
    expect(outcome.emailsFailed[0]?.message).toBe('network unreachable');
  });

  it('sends nothing at all for a user with no accounts', async () => {
    setup();
    loadInputsMock.mockResolvedValue(inputsFor({ hasAccounts: false }));

    const outcome = await produceBounceAlerts();

    expect(outcome.considered).toBe(1);
    expect(outcome.sent).toBe(0);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('sends nothing when nothing is at risk', async () => {
    setup();
    loadInputsMock.mockResolvedValue(inputsFor({ startingBalance: 100_000_000, obligations: [] }));

    const outcome = await produceBounceAlerts();

    expect(outcome.sent).toBe(0);
    expect(outcome.emailsSent).toBe(0);
  });
});
