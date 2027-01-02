// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The settings endpoint.
 *
 * The property worth protecting is that GET never writes. A settings read that
 * upserts a row is a read that fails on a replica and quietly changes data when
 * somebody caches it, and the defect would only show up in production.
 */

const getSettingsMock = vi.fn();
const updateActionMock = vi.fn();

vi.mock('@/lib/cashflow/inputs', () => ({
  getCashflowSettings: (...args: unknown[]) => getSettingsMock(...args),
}));

vi.mock('@/lib/actions/cashflow-settings-actions', () => ({
  updateCashflowSettingsAction: (...args: unknown[]) => updateActionMock(...args),
}));

const authenticateMock = vi.fn();
vi.mock('@/lib/api/auth', () => ({
  authenticateRequest: (...args: unknown[]) => authenticateMock(...args),
  withUser: async (_auth: unknown, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('@/lib/api/rate-limit', () => ({
  enforceRateLimit: () => null,
}));

const { GET, PUT, POST } = await import('./route');

const USER_ID = '11111111-1111-4111-8111-111111111111';

const authed = () =>
  authenticateMock.mockResolvedValue({
    auth: { user: { id: USER_ID, email: 'a@example.test' }, accessToken: 'token' },
    response: null,
  });

const getRequest = () => new Request('https://example.test/api/cashflow/settings');

const putRequest = (body: unknown) =>
  new Request('https://example.test/api/cashflow/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const settings = {
  safetyBuffer: 500_000,
  lowBalanceThreshold: 200_000,
  salaryDay: 1,
  forecastHorizonDays: 45,
  bounceWarningDays: 3,
  notifyInApp: true,
  notifyEmail: true,
  notifyPush: false,
  weeklyVerdictEnabled: true,
  verdictLanguage: 'en',
};

describe('GET /api/cashflow/settings', () => {
  beforeEach(() => vi.clearAllMocks());

  it('refuses an unauthenticated caller', async () => {
    authenticateMock.mockResolvedValue({
      auth: null,
      response: new Response(JSON.stringify({ success: false }), { status: 401 }),
    });

    const response = await GET(getRequest());

    expect(response.status).toBe(401);
    expect(getSettingsMock).not.toHaveBeenCalled();
  });

  it('returns the settings with a display form for the money fields', async () => {
    authed();
    getSettingsMock.mockResolvedValue(settings);

    const body = (await (await GET(getRequest())).json()) as {
      data: { safetyBuffer: number; safetyBufferDisplay: string };
    };

    expect(body.data.safetyBuffer).toBe(500_000);
    expect(body.data.safetyBufferDisplay).toBe('5000.00');
  });

  it('returns defaults for a user who has never saved anything', async () => {
    authed();
    getSettingsMock.mockResolvedValue({
      ...settings,
      safetyBuffer: 0,
      salaryDay: null,
    });

    const body = (await (await GET(getRequest())).json()) as {
      data: { safetyBufferDisplay: string; salaryDay: number | null };
    };

    expect(body.data.safetyBufferDisplay).toBe('0.00');
    expect(body.data.salaryDay).toBeNull();
  });
});

describe('PUT /api/cashflow/settings', () => {
  beforeEach(() => vi.clearAllMocks());

  it('refuses an unauthenticated caller before parsing the body', async () => {
    authenticateMock.mockResolvedValue({
      auth: null,
      response: new Response(JSON.stringify({ success: false }), { status: 401 }),
    });

    const response = await PUT(putRequest({ salaryDay: 5 }));

    expect(response.status).toBe(401);
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('saves through the action, which applies the validation', async () => {
    authed();
    updateActionMock.mockResolvedValue({ success: true, data: { ...settings, salaryDay: 5 } });

    const response = await PUT(putRequest({ salaryDay: 5 }));
    const body = (await response.json()) as { success: boolean; data: { salaryDay: number } };

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(updateActionMock).toHaveBeenCalledWith({ salaryDay: 5 });
  });

  it('rejects a non-JSON body with 415 rather than guessing', async () => {
    authed();

    const response = await PUT(
      new Request('https://example.test/api/cashflow/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'salaryDay=5',
      })
    );

    expect(response.status).toBe(415);
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('passes an action failure through with its status', async () => {
    authed();
    updateActionMock.mockResolvedValue({
      success: false,
      error: 'Salary day must be between 1 and 31',
      code: 'VALIDATION_ERROR',
      statusCode: 422,
    });

    const response = await PUT(putRequest({ salaryDay: 40 }));
    expect(response.status).toBe(422);
  });
});

describe('POST /api/cashflow/settings', () => {
  it('answers 405 and names the verb to use', async () => {
    /** `POST` returns a response synchronously; there is nothing to await. */
    const response = POST();
    const body = (await response.json()) as { error: { message: string } };

    expect(response.status).toBe(405);
    expect(body.error.message).toContain('Use PUT');
  });
});
