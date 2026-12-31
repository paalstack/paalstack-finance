// @vitest-environment node

import { describe, expect, it } from 'vitest';

import { type CursorPayload } from './pagination';

/**
 * These test the pure helpers only. The aggregation itself needs a database, so it
 * is covered by `scripts/verify-rest-reports.ts` against the real one rather than
 * mocked here — a mocked aggregate proves the mock, not the SQL.
 */

describe('notification cursor', () => {
  it('encodes the timestamp and id, and mirrors the date part', async () => {
    const { notificationCursor } = await import('./notifications');
    const row = { createdAt: new Date('2026-12-30T10:11:12.000Z'), id: 'abc-123' };
    const cursor: CursorPayload = notificationCursor(row);

    expect(cursor.t).toBe('2026-12-30T10:11:12.000Z');
    expect(cursor.i).toBe('abc-123');
    // The shared cursor shape has a `d` field; for notifications the key is
    // (createdAt, id), so `d` mirrors the timestamp rather than being absent.
    expect(cursor.d).toBe('2026-12-30');
  });
});

describe('family validation is delegated, not duplicated', () => {
  it('createFamilySchema rejects a one-character name', async () => {
    const { createFamilySchema } = await import('@/lib/validations/family');
    expect(createFamilySchema.safeParse({ name: 'x', currency: 'INR' }).success).toBe(false);
  });

  it('joinFamilySchema upper-cases the code', async () => {
    const { joinFamilySchema } = await import('@/lib/validations/family');
    const parsed = joinFamilySchema.safeParse({ inviteCode: 'abcd-1234' });
    expect(parsed.success && parsed.data.inviteCode).toBe('ABCD-1234');
  });

  it('updateMemberRoleSchema refuses owner as an assignable role', async () => {
    // Ownership transfer is a separate flow; a role dropdown must not reach it.
    const { updateMemberRoleSchema } = await import('@/lib/validations/family');
    const parsed = updateMemberRoleSchema.safeParse({
      memberId: '11111111-1111-4111-8111-111111111111',
      role: 'owner',
    });
    expect(parsed.success).toBe(false);
  });
});
