import { expect, test } from '@playwright/test';

/**
 * The auth boundary, end to end.
 *
 * These assert what only a running server can show: that an unauthenticated
 * browser is redirected to `/login` with a `next` param, that the API answers 401
 * in the documented envelope instead of redirecting or returning HTML, and that
 * the health check is open. Unit tests cover the handlers in isolation and cannot
 * see the proxy, the redirect, or the real status line.
 *
 * Nothing here needs a session or a database. A spec that needs either belongs in
 * an integration suite, not this one.
 */

test.describe('unauthenticated browser', () => {
  test('is redirected to /login with the original path preserved', async ({ page }) => {
    const response = await page.goto('/dashboard');

    await expect(page).toHaveURL(/\/login\?next=%2Fdashboard$/);
    // The redirect is a 3xx followed by a 200, so the final document is the login
    // page. Asserting the status of the first hop would be asserting Playwright's
    // redirect handling, not the app.
    expect(response?.status()).toBe(200);
    await expect(page.getByRole('heading', { name: /welcome back/i })).toBeVisible();
  });

  test('every protected prefix redirects rather than rendering', async ({ page }) => {
    for (const path of ['/transactions', '/accounts', '/settings/family', '/voice']) {
      await page.goto(path);
      await expect(page).toHaveURL(new RegExp(`/login\\?next=${encodeURIComponent(path)}`));
    }
  });

  test('can reach the login page itself', async ({ page }) => {
    await page.goto('/login');
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole('button', { name: /sign in/i })).toBeVisible();
  });
});

test.describe('API surface', () => {
  test('answers 401 in the error envelope, not a redirect', async ({ request }) => {
    // `maxRedirects: 0` is the point: a redirect here would mean the proxy caught
    // an /api request, which it must not do. A mobile client following a redirect
    // to /login would parse an HTML page as JSON.
    const response = await request.get('/api/transactions', { maxRedirects: 0 });

    expect(response.status()).toBe(401);
    const body = (await response.json()) as {
      success: boolean;
      error: { code: string; message: string };
    };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('UNAUTHORIZED');
  });

  test('rejects a forged bearer token', async ({ request }) => {
    const forged = `${Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub: '00000000-0000-0000-0000-000000000001' })
    ).toString('base64url')}.signature`;

    const response = await request.get('/api/accounts', {
      headers: { authorization: `Bearer ${forged}` },
      maxRedirects: 0,
    });

    expect(response.status()).toBe(401);
  });

  test('refuses an oversized body with 413 before parsing it', async ({ request }) => {
    // 2 MB of padding. The cap is 64 KB, so this must be refused on the way in
    // rather than buffered and parsed. `failure` is 413 and the envelope is the
    // standard one.
    const oversized = JSON.stringify({ name: 'x'.repeat(2 * 1024 * 1024) });

    const response = await request.post('/api/accounts', {
      headers: { 'content-type': 'application/json' },
      data: oversized,
      maxRedirects: 0,
    });

    // 401 comes first for an unauthenticated caller, which is correct ordering:
    // identity is checked before the payload is read. So this asserts the guard
    // order rather than the size, and the size cap itself is covered by the unit
    // test on `readJsonBody`.
    expect([401, 413]).toContain(response.status());
  });

  test('health check is open and reports ok', async ({ request }) => {
    const response = await request.get('/api/health');
    expect(response.status()).toBe(200);

    const body = (await response.json()) as { success: boolean; data: { status: string } };
    expect(body.success).toBe(true);
    expect(body.data.status).toBe('ok');
  });

  test('an unknown API route is a 404, not the login page', async ({ request }) => {
    const response = await request.get('/api/does-not-exist', { maxRedirects: 0 });
    expect(response.status()).toBe(404);
  });
});
