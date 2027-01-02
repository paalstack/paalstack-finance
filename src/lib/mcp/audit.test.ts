// @vitest-environment node

import { describe, expect, it } from 'vitest';

import { ValidationError, ForbiddenError } from '@/lib/utils/error';

import {
  MAX_MESSAGE_LENGTH,
  describeError,
  normaliseToolName,
  redact,
  shouldRecord,
} from './audit';

/**
 * The two pure rules the audit trail rests on.
 *
 * Both are tested here rather than through a database because both are policy,
 * and policy that only exists inside an INSERT is policy nobody can review.
 *
 *   - `redact` decides what may be stored. It is the reason a future tool that
 *     takes a credential cannot leak one into a table the user reads.
 *   - `shouldRecord` decides what gets a row at all. Getting it wrong in the
 *     permissive direction fills the table with read traffic; wrong in the
 *     restrictive direction loses the record of a refused write.
 */

describe('redact', () => {
  it('removes a credential by field name, not by value shape', () => {
    // The point of key-based redaction: this value matches no known token format,
    // and it is still a secret because of what the field is called.
    expect(redact({ apiKey: 'sk-live-abc123' })).toEqual({ apiKey: '[redacted]' });
    expect(redact({ Authorization: 'Bearer xyz' })).toEqual({ Authorization: '[redacted]' });
    expect(redact({ refresh_token: 'abc' })).toEqual({ refresh_token: '[redacted]' });
    expect(redact({ password: 'hunter2' })).toEqual({ password: '[redacted]' });
    expect(redact({ credentials: { a: 1 } })).toEqual({ credentials: '[redacted]' });
  });

  it('reaches nested objects and arrays', () => {
    expect(redact({ outer: { inner: [{ token: 'pfm_leak' }, { amount: 100 }] } })).toEqual({
      outer: { inner: [{ token: '[redacted]' }, { amount: 100 }] },
    });
  });

  it('keeps the fields an audit actually needs', () => {
    const args = {
      amount: 120,
      type: 'expense',
      description: 'coffee',
      accountId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'abc-123',
    };

    // `idempotencyKey` contains no secret word, so it survives, which is what
    // makes a replay traceable.
    expect(redact(args)).toEqual(args);
  });

  it('does not recurse forever on a deep structure', () => {
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 20; i += 1) deep = { nested: deep };

    expect(() => redact(deep)).not.toThrow();
    expect(JSON.stringify(redact(deep))).toContain('[truncated]');
  });

  it('bounds an array rather than copying a whole response', () => {
    const many = redact({ rows: Array.from({ length: 500 }, (_, i) => i) }) as {
      rows: number[];
    };
    expect(many.rows).toHaveLength(50);
  });

  it('normalises null and undefined to null, so the column is unambiguous', () => {
    expect(redact(undefined)).toBeNull();
    expect(redact(null)).toBeNull();
  });

  it('serialises a Date instead of storing an object', () => {
    const out = redact({ at: new Date('2027-01-02T00:00:00.000Z') }) as { at: string };
    expect(out.at).toBe('2027-01-02T00:00:00.000Z');
  });

  it('truncates a string long enough to be a payload rather than a field', () => {
    const out = redact({ note: 'x'.repeat(5_000) }) as { note: string };
    expect(out.note.length).toBeLessThan(5_000);
    expect(out.note.endsWith('…')).toBe(true);
  });
});

describe('shouldRecord', () => {
  it('records every write, successful or not', () => {
    expect(shouldRecord({ mutating: true, outcome: 'success' })).toBe(true);
    expect(shouldRecord({ mutating: true, outcome: 'error' })).toBe(true);
  });

  it('records a failed read, because a refused read is a scope probe', () => {
    expect(shouldRecord({ mutating: false, outcome: 'error' })).toBe(true);
  });

  it('drops a successful read, which is not what an audit is for', () => {
    expect(shouldRecord({ mutating: false, outcome: 'success' })).toBe(false);
  });
});

describe('describeError', () => {
  it('takes the stable code from a FinanceError', () => {
    expect(describeError(new ValidationError('Amount must be a whole rupee'))).toEqual({
      code: 'VALIDATION_ERROR',
      message: 'Amount must be a whole rupee',
    });
  });

  it('keeps the code distinct from the message, so a report can group', () => {
    const { code } = describeError(new ForbiddenError('This token is read-only.'));
    expect(code).toBe('FORBIDDEN');
  });

  it('falls back to the class name for an arbitrary throw', () => {
    expect(describeError(new TypeError('x is not a function'))).toEqual({
      code: 'TypeError',
      message: 'x is not a function',
    });
  });

  it('survives a non-Error throw', () => {
    expect(describeError('plain string').code).toBe('Unknown');
  });

  it('truncates a long message rather than storing a stack trace', () => {
    const { message } = describeError(new Error('e'.repeat(2_000)));
    expect(message.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH + 1);
  });
});

describe('normaliseToolName', () => {
  it('keeps a normal tool name untouched', () => {
    expect(normaliseToolName('add_transaction')).toBe('add_transaction');
    expect(normaliseToolName('get_spending_summary')).toBe('get_spending_summary');
  });

  it('cannot be used to write a name that reads as a different tool', () => {
    // Whitespace and control characters would let a stored name look like two
    // entries, or like nothing at all.
    expect(normaliseToolName('add\ntransaction')).toBe('add_transaction');
    expect(normaliseToolName('   ')).toBe('unknown');
    expect(normaliseToolName('')).toBe('unknown');
  });
});
