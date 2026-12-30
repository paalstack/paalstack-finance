import type { FamilyMemberRole } from '@/lib/db/schema/family-members';

/**
 * Role ranking with no runtime dependencies — deliberately import-free so the
 * write-path guards can be unit tested without booting Supabase or env
 * validation. `lib/auth/roles.ts` re-exports these for callers that also need
 * the DB-backed membership lookup.
 */
export const FAMILY_ROLE_RANK: Record<FamilyMemberRole, number> = {
  viewer: 0,
  member: 1,
  admin: 2,
  owner: 3,
};

/** Higher rank = more privilege. Used for "at least this role" checks. */
export const canManageFamily = (role: FamilyMemberRole): boolean =>
  FAMILY_ROLE_RANK[role] >= FAMILY_ROLE_RANK.admin;

export const canWriteFamilyData = (role: FamilyMemberRole): boolean =>
  FAMILY_ROLE_RANK[role] >= FAMILY_ROLE_RANK.member;

export const hasFamilyRoleAtLeast = (role: FamilyMemberRole, minimum: FamilyMemberRole): boolean =>
  FAMILY_ROLE_RANK[role] >= FAMILY_ROLE_RANK[minimum];
