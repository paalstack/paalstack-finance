// @vitest-environment node

import { describe, expect, it } from 'vitest';

import { GET as getBudgetProgress } from '@/app/api/reports/budget-progress/route';
import { GET as getMonthlyTrend } from '@/app/api/reports/monthly-trend/route';
import { GET as getSpending } from '@/app/api/reports/spending-by-category/route';
import { GET as getSummary } from '@/app/api/dashboard/summary/route';
import { GET as getFamilies } from '@/app/api/families/route';
import { GET as getNotifications } from '@/app/api/notifications/route';
import { GET as getUnread } from '@/app/api/notifications/unread-count/route';

/**
 * The new read routes must reject an unauthenticated caller with 401 before they
 * touch the database. Same reasoning as `routes.test.ts`: a handler that queries
 * first either throws a connection error here or, in production, returns data.
 */

const unauthenticated = (path = '/api/x') => new Request(`https://example.test${path}`);

const routes = [
  ['/api/dashboard/summary', getSummary],
  ['/api/reports/spending-by-category', getSpending],
  ['/api/reports/monthly-trend', getMonthlyTrend],
  ['/api/reports/budget-progress', getBudgetProgress],
  ['/api/families', getFamilies],
  ['/api/notifications', getNotifications],
  ['/api/notifications/unread-count', getUnread],
] as const;

describe('report, family and notification routes require auth', () => {
  it.each(routes)('%s answers 401 without credentials', async (path, handler) => {
    const response = await handler(unauthenticated(path));
    expect(response.status).toBe(401);
  });

  it.each(routes)('%s answers with the error envelope', async (path, handler) => {
    const response = await handler(unauthenticated(path));
    const body = (await response.json()) as { success: boolean; error: { code: string } };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('UNAUTHORIZED');
  });
});

describe('summary date range validation', () => {
  it('is reachable only with a token, so a bad range is checked after auth', async () => {
    // The 401 must win over the 422: an unauthenticated caller should not learn
    // anything about parameter validation.
    const response = await getSummary(unauthenticated('/api/dashboard/summary?from=2026-01-01'));
    expect(response.status).toBe(401);
  });
});
