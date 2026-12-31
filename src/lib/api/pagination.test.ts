import { describe, expect, it } from 'vitest';

import { decodeCursor, encodeCursor, paginate, readCursorParams } from './pagination';

/**
 * The cursor is the only thing standing between a scrolling client and a
 * duplicated or skipped row, so the failure that matters is a cursor that
 * silently decodes to something plausible but wrong.
 *
 * A malformed cursor must be a 422, never a silent restart at page one: restarting
 * means the client re-appends every row it already had.
 */

const sample = {
  d: '2026-12-30',
  t: '2026-12-30T10:11:12.000Z',
  i: 'a1b2c3d4-0000-4000-8000-000000000000',
};

describe('encodeCursor / decodeCursor', () => {
  it('round-trips a payload', () => {
    expect(decodeCursor(encodeCursor(sample))).toEqual(sample);
  });

  it('produces a URL-safe string', () => {
    // A cursor goes in a query string unescaped; `+`, `/` and `=` would break it.
    const cursor = encodeCursor(sample);
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('rejects a cursor that is not base64 JSON', () => {
    expect(() => decodeCursor('not-a-cursor')).toThrow(/Invalid cursor/);
  });

  it('rejects valid base64 that is not a cursor', () => {
    const encoded = Buffer.from(JSON.stringify({ nope: true })).toString('base64url');
    expect(() => decodeCursor(encoded)).toThrow(/Invalid cursor/);
  });

  it('rejects a cursor with empty fields', () => {
    // A cursor with an empty id would seek to the start of the date group and
    // replay rows the client already has.
    const encoded = Buffer.from(JSON.stringify({ d: '2026-12-30', t: '', i: 'x' })).toString(
      'base64url'
    );
    expect(() => decodeCursor(encoded)).toThrow(/Invalid cursor/);
  });

  it('rejects a truncated cursor', () => {
    const cursor = encodeCursor(sample);
    expect(() => decodeCursor(cursor.slice(0, cursor.length - 5))).toThrow(/Invalid cursor/);
  });
});

describe('paginate', () => {
  const rows = [1, 2, 3, 4, 5];
  const toCursor = (n: number) => ({
    d: `2026-12-0${n}`,
    t: `2026-12-0${n}T00:00:00.000Z`,
    i: `id-${n}`,
  });

  it('trims the probe row and reports another page', () => {
    // Callers fetch limit + 1 to detect a next page without a COUNT.
    const page = paginate(rows, 4, toCursor);
    expect(page.items).toEqual([1, 2, 3, 4]);
    expect(page.hasNextPage).toBe(true);
    expect(page.nextCursor).not.toBeNull();
  });

  it('reports no next page when the probe row is absent', () => {
    const page = paginate(rows, 5, toCursor);
    expect(page.items).toHaveLength(5);
    expect(page.hasNextPage).toBe(false);
    expect(page.nextCursor).toBeNull();
  });

  it('builds the cursor from the last returned row, not the probe', () => {
    const page = paginate(rows, 3, toCursor);
    const decoded = decodeCursor(page.nextCursor as string);
    // Row 4 is the probe. Cursoring from it would skip row 4 entirely.
    expect(decoded.i).toBe('id-3');
  });

  it('handles an empty page', () => {
    const page = paginate([], 10, toCursor);
    expect(page.items).toEqual([]);
    expect(page.nextCursor).toBeNull();
    expect(page.hasNextPage).toBe(false);
  });

  it('handles an exact fit without claiming another page', () => {
    const page = paginate([1, 2], 2, toCursor);
    expect(page.hasNextPage).toBe(false);
  });
});

describe('readCursorParams', () => {
  const url = (qs: string) => new URL(`https://example.test/api/transactions${qs}`);

  it('reads both params', () => {
    expect(readCursorParams(url('?cursor=abc&limit=50'))).toEqual({ cursor: 'abc', limit: 50 });
  });

  it('treats an empty cursor as absent', () => {
    // `?cursor=` is what a client sends when it interpolates a null.
    expect(readCursorParams(url('?cursor=')).cursor).toBeNull();
  });

  it('returns null for a non-numeric limit rather than NaN', () => {
    // NaN would reach the query builder as a limit and silently return nothing.
    expect(readCursorParams(url('?limit=abc')).limit).toBeNull();
  });

  it('returns null when nothing is set', () => {
    expect(readCursorParams(url(''))).toEqual({ cursor: null, limit: null });
  });
});
