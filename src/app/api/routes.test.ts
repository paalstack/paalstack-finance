// @vitest-environment node

import { describe, expect, it } from 'vitest';

import { GET as getAccounts } from './accounts/route';
import { GET as getBudgets } from './budgets/route';
import { GET as getCategories } from './categories/route';
import { GET as getLoans } from './loans/route';
import { GET as getRecurring } from './recurring-transactions/route';
import { GET as getTransactions } from './transactions/route';

/**
 * Every route must reject an unauthenticated request with 401 before it touches
 * the database.
 *
 * This is a smoke test on purpose: it calls each exported handler directly with
 * a bare request and asserts the guard ran first. A handler that queries before
 * checking auth would either throw a connection error here (no database in a
 * unit test) or, worse in production, return data. Both show up as a non-401 and
 * fail.
 */

const unauthenticated = () => new Request('https://example.test/api/x');

const routes = [
  ['/api/transactions', getTransactions],
  ['/api/accounts', getAccounts],
  ['/api/budgets', getBudgets],
  ['/api/categories', getCategories],
  ['/api/loans', getLoans],
  ['/api/recurring-transactions', getRecurring],
] as const;

/**
 * The paginated lists must reject a malformed cursor with 422 rather than
 * restarting at page one.
 *
 * This cannot be asserted through the handlers here, because they authenticate
 * before they parse a query and an unauthenticated request never reaches the
 * cursor. The cursor decoder is a pure function, so it is tested directly in
 * `lib/api/pagination.test.ts`; what this file pins is the guard order, which is
 * why the cases below are about auth rather than paging.
 */

describe('REST routes require authentication', () => {
  it.each(routes)('%s answers 401 without credentials', async (_path, handler) => {
    const response = await handler(unauthenticated());
    expect(response.status).toBe(401);
  });

  it.each(routes)(
    '%s answers with the error envelope, not a bare string',
    async (_path, handler) => {
      const response = await handler(unauthenticated());
      const body = (await response.json()) as {
        success: boolean;
        error: { code: string; message: string };
      };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('UNAUTHORIZED');
      expect(typeof body.error.message).toBe('string');
    }
  );

  it.each(routes)('%s rejects a forged token', async (_path, handler) => {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({ sub: '00000000-0000-0000-0000-000000000001' })
    ).toString('base64url');
    const response = await handler(
      new Request('https://example.test/api/x', {
        headers: { authorization: `Bearer ${header}.${payload}.forged` },
      })
    );
    expect(response.status).toBe(401);
  });
});
