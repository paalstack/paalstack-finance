import { describe, expect, it } from 'vitest';

import {
  ForbiddenError,
  NotFoundError,
  RateLimitedError,
  UnauthorizedError,
} from '@/lib/utils/error';

import { fromActionResult, handleRouteError } from './respond';

/**
 * The status code is the API's only way to tell a client what went wrong.
 * Flattening every failure to 500 would make "this row is not yours" and "your
 * JSON is malformed" indistinguishable, and a mobile client cannot decide
 * whether to retry, re-authenticate or show a form error.
 */

const bodyOf = async (response: Response) => (await response.json()) as unknown;

describe('handleRouteError', () => {
  it('keeps 403 for a forbidden write', async () => {
    // What resolveWriteFamilyId throws when a client sends a family the account
    // does not belong to. This must not become a 500.
    const response = handleRouteError(new ForbiddenError('Not your family'));
    expect(response.status).toBe(403);
    const body = (await bodyOf(response)) as { success: boolean; error: { code: string } };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('keeps 401 for a missing session', () => {
    expect(handleRouteError(new UnauthorizedError()).status).toBe(401);
  });

  it('keeps 404 for a missing row', () => {
    expect(handleRouteError(new NotFoundError('Transaction')).status).toBe(404);
  });

  it('keeps 429 for a rate limit', () => {
    expect(handleRouteError(new RateLimitedError()).status).toBe(429);
  });

  it('falls back to 500 for an unknown error without leaking internals', async () => {
    const response = handleRouteError(new Error('connection string postgres://secret@host'));
    expect(response.status).toBe(500);
    const body = (await bodyOf(response)) as { error: { message: string } };
    // A raw driver message would put infrastructure detail in a client response.
    expect(body.error.message).not.toContain('secret');
  });
});

describe('fromActionResult', () => {
  it('returns 200 and the data on success', async () => {
    const response = fromActionResult({ success: true, data: { id: 'abc' } });
    expect(response.status).toBe(200);
    const body = (await bodyOf(response)) as { success: boolean; data: { id: string } };
    expect(body.success).toBe(true);
    expect(body.data.id).toBe('abc');
  });

  it('maps a not-found action failure to 404', () => {
    const response = fromActionResult(
      { success: false, error: 'Transaction not found' },
      { notFound: 'not found' }
    );
    expect(response.status).toBe(404);
  });

  it('maps a validation action failure to 422', () => {
    const response = fromActionResult({ success: false, error: 'Amount must be positive' });
    expect(response.status).toBe(422);
  });

  it('keeps 403 when the action reports a forbidden write', () => {
    // The real defect: a family the caller cannot write to came back as 422,
    // telling the client its payload was wrong when the payload was fine.
    const response = fromActionResult({
      success: false,
      error: 'You do not have permission to write to this family',
      code: 'FORBIDDEN',
      statusCode: 403,
    });
    expect(response.status).toBe(403);
  });

  it('keeps 404 when the action reports a missing row', () => {
    const response = fromActionResult({
      success: false,
      error: 'Transaction not found',
      code: 'NOT_FOUND',
      statusCode: 404,
    });
    expect(response.status).toBe(404);
  });

  it('prefers the domain status over message matching', () => {
    // A 403 whose message happens to contain "not found" must not become a 404.
    const response = fromActionResult({
      success: false,
      error: 'Family not found or you cannot write to it',
      code: 'FORBIDDEN',
      statusCode: 403,
    });
    expect(response.status).toBe(403);
  });

  it('honours a caller-supplied success status', () => {
    const response = fromActionResult({ success: true, data: { id: 'x' } }, { successStatus: 201 });
    expect(response.status).toBe(201);
  });
});
