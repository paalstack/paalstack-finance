import { describe, expect, it } from 'vitest';

import { canManageFamily, canWriteFamilyData, hasFamilyRoleAtLeast } from './role-rank';

/**
 * The family role check is the difference between a viewer being read-only and
 * a viewer editing the household's books. These assertions pin the boundary.
 */
describe('canWriteFamilyData', () => {
  it('allows member, admin and owner', () => {
    expect(canWriteFamilyData('member')).toBe(true);
    expect(canWriteFamilyData('admin')).toBe(true);
    expect(canWriteFamilyData('owner')).toBe(true);
  });

  it('denies viewer', () => {
    expect(canWriteFamilyData('viewer')).toBe(false);
  });
});

describe('canManageFamily', () => {
  it('allows admin and owner only', () => {
    expect(canManageFamily('admin')).toBe(true);
    expect(canManageFamily('owner')).toBe(true);
    expect(canManageFamily('member')).toBe(false);
    expect(canManageFamily('viewer')).toBe(false);
  });
});

describe('hasFamilyRoleAtLeast', () => {
  it('ranks owner above admin above member above viewer', () => {
    expect(hasFamilyRoleAtLeast('owner', 'admin')).toBe(true);
    expect(hasFamilyRoleAtLeast('admin', 'admin')).toBe(true);
    expect(hasFamilyRoleAtLeast('member', 'admin')).toBe(false);
    expect(hasFamilyRoleAtLeast('viewer', 'member')).toBe(false);
  });
});
