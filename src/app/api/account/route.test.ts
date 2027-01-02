// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The two account endpoints.
 *
 * The export is a read and the delete is the most destructive call in the app, so the
 * tests are lopsided on purpose: four for the download, and every gate on the delete.
 *
 * The gates that must never be removable:
 *
 *   - a bearer token cannot delete the account, because an MCP token exists to answer
 *     questions and a prompted tool call must not be able to destroy the ledger;
 *   - the confirmation has to be the account's own email, because a destructive action
 *     this large must not be reachable by a stray request with an empty body.
 */

const buildExportMock = vi.fn();
vi.mock('@/lib/account/export', () => ({
  buildUserExport: (...args: unknown[]) => buildExportMock(...args),
}));

const deleteAccountMock = vi.fn();
vi.mock('@/lib/account/delete', () => ({
  deleteUserAccount: (...args: unknown[]) => deleteAccountMock(...args),
}));

const authenticateMock = vi.fn();
vi.mock('@/lib/api/auth', () => ({
  authenticateRequest: (...args: unknown[]) => authenticateMock(...args),
}));

vi.mock('@/lib/api/rate-limit', () => ({
  enforceRateLimit: () => null,
}));

const exportRoute = await import('./export/route');
const deleteRoute = await import('./route');

const USER_ID = '11111111-1111-4111-8111-111111111111';
const EMAIL = 'owner@example.test';

const cookieAuth = () =>
  authenticateMock.mockResolvedValue({
    auth: { user: { id: USER_ID, email: EMAIL }, accessToken: null },
    response: null,
  });

const bearerAuth = () =>
  authenticateMock.mockResolvedValue({
    auth: { user: { id: USER_ID, email: EMAIL }, accessToken: 'pfm_live_token' },
    response: null,
  });

const unauth = () =>
  authenticateMock.mockResolvedValue({
    auth: null,
    response: new Response(JSON.stringify({ success: false }), { status: 401 }),
  });

const exportRequest = () => new Request('https://example.test/api/account/export');

const deleteRequest = (body: unknown) =>
  new Request('https://example.test/api/account', {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const exportFile = {
  exportVersion: 1,
  app: 'PaalMoney',
  generatedAt: '2027-01-02T15:00:00.000Z',
  note: 'A complete copy.',
  subject: {
    userId: USER_ID,
    email: EMAIL,
    fullName: null,
    currency: 'INR',
    timezone: 'Asia/Kolkata',
    memberSince: '2026-07-06T08:02:07.000Z',
  },
  counts: { transactions: 0 },
  truncated: [],
  excluded: [],
  data: {},
};

describe('GET /api/account/export', () => {
  beforeEach(() => vi.clearAllMocks());

  it('refuses an unauthenticated caller before building anything', async () => {
    unauth();

    const response = await exportRoute.GET(exportRequest());

    expect(response.status).toBe(401);
    expect(buildExportMock).not.toHaveBeenCalled();
  });

  it('serves the file as a download, not as a page', async () => {
    cookieAuth();
    buildExportMock.mockResolvedValue(exportFile);

    const response = await exportRoute.GET(exportRequest());

    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toContain('attachment');
    expect(response.headers.get('content-disposition')).toContain(
      'paalmoney-export-2027-01-02.json'
    );
  });

  it('forbids a shared cache from holding the file', async () => {
    cookieAuth();
    buildExportMock.mockResolvedValue(exportFile);

    const response = await exportRoute.GET(exportRequest());

    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });

  it('answers 404 rather than an empty file when there is no account', async () => {
    cookieAuth();
    buildExportMock.mockResolvedValue(null);

    const response = await exportRoute.GET(exportRequest());

    expect(response.status).toBe(404);
  });

  it('scopes the export to the caller own id', async () => {
    cookieAuth();
    buildExportMock.mockResolvedValue(exportFile);

    await exportRoute.GET(exportRequest());

    expect(buildExportMock).toHaveBeenCalledWith(USER_ID);
  });
});

describe('DELETE /api/account', () => {
  beforeEach(() => vi.clearAllMocks());

  it('refuses an unauthenticated caller', async () => {
    unauth();

    const response = await deleteRoute.DELETE(deleteRequest({ confirm: EMAIL }));

    expect(response.status).toBe(401);
    expect(deleteAccountMock).not.toHaveBeenCalled();
  });

  it('refuses a bearer token, so an API client cannot delete the account', async () => {
    bearerAuth();

    const response = await deleteRoute.DELETE(deleteRequest({ confirm: EMAIL }));
    const body = (await response.json()) as { error: { message: string } };

    expect(response.status).toBe(403);
    expect(body.error.message).toContain('web app');
    expect(deleteAccountMock).not.toHaveBeenCalled();
  });

  it('refuses when the confirmation is missing', async () => {
    cookieAuth();

    const response = await deleteRoute.DELETE(deleteRequest({}));

    expect(response.status).toBe(422);
    expect(deleteAccountMock).not.toHaveBeenCalled();
  });

  it('refuses when the confirmation is the wrong email', async () => {
    cookieAuth();

    const response = await deleteRoute.DELETE(deleteRequest({ confirm: 'someone@else.test' }));

    expect(response.status).toBe(422);
    expect(deleteAccountMock).not.toHaveBeenCalled();
  });

  it('accepts the confirmation case-insensitively and with whitespace', async () => {
    cookieAuth();
    deleteAccountMock.mockResolvedValue({
      deleted: true,
      cancelledSubscription: true,
      familiesLeft: 0,
    });

    const response = await deleteRoute.DELETE(
      deleteRequest({ confirm: `  ${EMAIL.toUpperCase()} ` })
    );

    expect(response.status).toBe(200);
    expect(deleteAccountMock).toHaveBeenCalled();
  });

  it('reports the delete with what it did', async () => {
    cookieAuth();
    deleteAccountMock.mockResolvedValue({
      deleted: true,
      cancelledSubscription: true,
      familiesLeft: 2,
    });

    const body = (await (await deleteRoute.DELETE(deleteRequest({ confirm: EMAIL }))).json()) as {
      data: { deleted: boolean; cancelledSubscription: boolean; familiesLeft: number };
    };

    expect(body.data.deleted).toBe(true);
    expect(body.data.cancelledSubscription).toBe(true);
    expect(body.data.familiesLeft).toBe(2);
  });

  it('passes the handover target through, and null when it is absent', async () => {
    cookieAuth();
    deleteAccountMock.mockResolvedValue({
      deleted: true,
      cancelledSubscription: false,
      familiesLeft: 0,
    });

    await deleteRoute.DELETE(deleteRequest({ confirm: EMAIL }));
    expect(deleteAccountMock).toHaveBeenLastCalledWith(USER_ID, { handOverOwnedFamiliesTo: null });

    await deleteRoute.DELETE(
      deleteRequest({
        confirm: EMAIL,
        handOverOwnedFamiliesTo: '33333333-3333-4333-8333-333333333333',
      })
    );
    expect(deleteAccountMock).toHaveBeenLastCalledWith(USER_ID, {
      handOverOwnedFamiliesTo: '33333333-3333-4333-8333-333333333333',
    });
  });

  it('answers 409 for a live subscription that could not be cancelled', async () => {
    cookieAuth();
    deleteAccountMock.mockResolvedValue({
      deleted: false,
      refusal: {
        code: 'BILLING_CANCEL_FAILED',
        message: 'Your subscription could not be cancelled.',
      },
    });

    const response = await deleteRoute.DELETE(deleteRequest({ confirm: EMAIL }));

    // 409, not 400: the request was fine, the account's state is what blocks it.
    expect(response.status).toBe(409);
  });

  it('answers 409 and names the blocking families when the user owns a shared one', async () => {
    cookieAuth();
    deleteAccountMock.mockResolvedValue({
      deleted: false,
      refusal: {
        code: 'OWNS_SHARED_FAMILY',
        message: 'You own a shared family.',
        blockedFamilies: [{ id: 'fam-1', name: 'The household', memberCount: 2 }],
      },
    });

    const response = await deleteRoute.DELETE(deleteRequest({ confirm: EMAIL }));
    const body = (await response.json()) as {
      error: { code: string; details: { name: string }[] };
    };

    expect(response.status).toBe(409);
    expect(body.error.code).toBe('OWNS_SHARED_FAMILY');
    expect(body.error.details[0]?.name).toBe('The household');
  });

  it('answers 404 when there is no account left to delete', async () => {
    cookieAuth();
    deleteAccountMock.mockResolvedValue({
      deleted: false,
      refusal: { code: 'NOT_FOUND', message: 'No account to delete.' },
    });

    const response = await deleteRoute.DELETE(deleteRequest({ confirm: EMAIL }));

    expect(response.status).toBe(404);
  });
});
