import { describe, expect, it } from 'vitest';

import { resolveWriteFamilyId, type WritableAccount } from './ownership';

const account = (overrides: Partial<WritableAccount> = {}): WritableAccount => ({
  id: 'acct-1',
  userId: 'user-1',
  familyId: null,
  currency: 'INR',
  isArchived: false,
  ...overrides,
});

/**
 * `resolveWriteFamilyId` decides which family a write is filed under. The
 * account wins, so a client cannot file a transaction into a family it does
 * not belong to while pointing at a personal account.
 */
describe('resolveWriteFamilyId', () => {
  it('returns null for a personal account with no requested family', () => {
    expect(resolveWriteFamilyId(account())).toBeNull();
  });

  it('returns the account family when the request matches it', () => {
    expect(resolveWriteFamilyId(account({ familyId: 'fam-1' }), 'fam-1')).toBe('fam-1');
  });

  it('rejects a requested family that differs from the account family', () => {
    expect(() => resolveWriteFamilyId(account({ familyId: 'fam-1' }), 'fam-2')).toThrow();
  });

  it('rejects requesting a family for a personal account', () => {
    expect(() => resolveWriteFamilyId(account({ familyId: null }), 'fam-2')).toThrow();
  });

  it('ignores a null requested family on a family account', () => {
    expect(resolveWriteFamilyId(account({ familyId: 'fam-1' }), null)).toBe('fam-1');
  });

  it('ignores an undefined requested family on a family account', () => {
    expect(resolveWriteFamilyId(account({ familyId: 'fam-1' }))).toBe('fam-1');
  });
});
