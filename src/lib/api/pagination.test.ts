import { describe, expect, it } from 'vitest';

import {
  decodeCursor,
  decodeListCursor,
  encodeCursor,
  encodeListCursor,
  paginate,
  paginateList,
  readCursorParams,
} from './pagination';

/**
 * The cursor is the only thing standing between a scrolling client and a
 * duplicated or skipped row, so the failure that matters is a cursor that
 * silently decodes to something plausible but wrong.
 *
 * A malformed cursor must be a 422, never a silent restart at page one: restarting
 * means the client re-appends every row it already had.
 */

const cursorSample = {
  d: '2026-12-30',
  t: '2026-12-30T10:11:12.000Z',
  i: 'a1b2c3d4-0000-4000-8000-000000000000',
};

describe('encodeCursor / decodeCursor', () => {
  it('round-trips a payload', () => {
    expect(decodeCursor(encodeCursor(cursorSample))).toEqual(cursorSample);
  });

  it('produces a URL-safe string', () => {
    // A cursor goes in a query string unescaped; `+`, `/` and `=` would break it.
    const cursor = encodeCursor(cursorSample);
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
    const cursor = encodeCursor(cursorSample);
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

describe('ListCursor', () => {
  const sample = { s: [true, 'Beta'], i: 'a1b2c3d4-0000-4000-8000-000000000000' };

  it('round-trips a list cursor', () => {
    expect(decodeListCursor(encodeListCursor(sample))).toEqual(sample);
  });

  it('produces a URL-safe string', () => {
    expect(encodeListCursor(sample)).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('accepts a cursor with no sort values', () => {
    // A single-key list sorts on `id` alone, so `s` may be empty. It is still a
    // valid cursor; the predicate just compares one column.
    const single = { s: [], i: sample.i };
    expect(decodeListCursor(encodeListCursor(single))).toEqual(single);
  });

  it('rejects a transaction cursor', () => {
    // The two shapes are deliberately incompatible, so a client that pages an
    // accounts list with a transactions cursor gets a 422 that names the problem
    // rather than an empty second page it reads as "no more accounts".
    expect(() => decodeListCursor(encodeCursor(cursorSample))).toThrow(/Invalid cursor/);
  });

  it('rejects a list cursor fed to the transaction decoder', () => {
    expect(() => decodeCursor(encodeListCursor(sample))).toThrow(/Invalid cursor/);
  });

  it('rejects an unknown value type in the sort key', () => {
    // A cursor is JSON from the wire. An object or array in `s` is not a value any
    // endpoint produces, and casting it into a SQL parameter is how a hand-built
    // cursor becomes an injection rather than a 422.
    const bad = Buffer.from(JSON.stringify({ s: [{ evil: true }], i: sample.i })).toString(
      'base64url'
    );
    expect(() => decodeListCursor(bad)).toThrow(/Invalid cursor/);
  });

  it('rejects an empty id', () => {
    const bad = Buffer.from(JSON.stringify({ s: ['x'], i: '' })).toString('base64url');
    expect(() => decodeListCursor(bad)).toThrow(/Invalid cursor/);
  });
});

describe('paginateList', () => {
  const rows = [
    { name: 'a', id: '1' },
    { name: 'b', id: '2' },
    { name: 'c', id: '3' },
  ];
  const toCursor = (row: { name: string; id: string }) => ({ s: [row.name], i: row.id });

  it('trims the probe row and cursors from the last kept row', () => {
    const page = paginateList(rows, 2, toCursor);
    expect(page.items).toHaveLength(2);
    expect(page.hasNextPage).toBe(true);

    const decoded = decodeListCursor(page.nextCursor as string);
    // Row `c` is the probe. Cursoring from it would skip it entirely.
    expect(decoded.i).toBe('2');
  });

  it('reports the end when the probe row is absent', () => {
    const page = paginateList(rows, 3, toCursor);
    expect(page.hasNextPage).toBe(false);
    expect(page.nextCursor).toBeNull();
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
