import { currentSupabaseClient } from '@/lib/auth/request-scope';
import { type FamilyMemberRole } from '@/lib/db/schema/family-members';
import { ForbiddenError, UnauthorizedError } from '@/lib/utils/error';

import { canWriteFamilyData } from './role-rank';
import { requireAuth } from './session';

export {
  FAMILY_ROLE_RANK,
  canManageFamily,
  canWriteFamilyData,
  hasFamilyRoleAtLeast,
} from './role-rank';

export type { FamilyMemberRole } from '@/lib/db/schema/family-members';

export type FamilyMembership = {
  familyId: string;
  role: FamilyMemberRole;
};

/**
 * Look up the caller's active membership for a family. Returns `null` when
 * the user has no active membership — never throws, so callers can branch on
 * "not a member" vs. genuine errors.
 */
export const getFamilyMembership = async (
  familyId: string,
  userId: string
): Promise<FamilyMembership | null> => {
  // Token-scoped on a bearer request, cookie-scoped in the browser. The role
  // check must run as the same caller either way, or a mobile write would be
  // authorized against the wrong session.
  const supabase = await currentSupabaseClient();
  const { data, error } = await supabase
    .from('family_members')
    .select('family_id, role')
    .eq('family_id', familyId)
    .eq('user_id', userId)
    .eq('status', 'active')
    .maybeSingle();

  if (error || !data) return null;
  return { familyId: data.family_id as string, role: data.role as FamilyMemberRole };
};

/**
 * Route/Server Action guard: require the caller to be an active member of
 * `familyId` with one of `allowedRoles`. Throws `UnauthorizedError` when
 * signed out, `ForbiddenError` when signed in but not privileged enough.
 *
 * This is app-level defense-in-depth on top of RLS — RLS is the ultimate
 * authorization boundary for direct Supabase client reads/writes, but any
 * server-side mutation path (Server Action, Route Handler) should fail fast
 * with a clear error instead of relying solely on a silent RLS-denied write.
 *
 * @example
 * const { membership } = await requireFamilyRole(familyId, ['owner', 'admin']);
 */
export const requireFamilyRole = async (familyId: string, allowedRoles: FamilyMemberRole[]) => {
  const { user, error } = await requireAuth();
  if (error || !user) throw new UnauthorizedError();

  const membership = await getFamilyMembership(familyId, user.id);
  if (!membership || !allowedRoles.includes(membership.role)) {
    throw new ForbiddenError('You do not have permission to manage this family');
  }

  return { user, membership };
};

/**
 * Requires the caller to be at least a `member` of `familyId` (viewers are
 * read-only). Used by the shared write guards in `lib/actions/_shared`.
 */
export const assertFamilyWriteAccess = async (familyId: string, userId: string): Promise<void> => {
  const membership = await getFamilyMembership(familyId, userId);
  if (!membership || !canWriteFamilyData(membership.role)) {
    throw new ForbiddenError('You do not have permission to write to this family');
  }
};
