import { and, asc, eq, ne } from 'drizzle-orm';

import { logFamilyActivity } from '@/lib/actions/_shared/activity-log';
import { canManageFamily, canWriteFamilyData } from '@/lib/auth/role-rank';
import { db } from '@/lib/db';
import { families, familyMembers, profiles } from '@/lib/db/schema';
import { type FamilyMemberRole } from '@/lib/db/schema/family-members';
import { ForbiddenError, NotFoundError, ValidationError } from '@/lib/utils/error';
import {
  type CreateFamilyInput,
  type JoinFamilyInput,
  type UpdateMemberRoleInput,
  createFamilySchema,
  joinFamilySchema,
  updateMemberRoleSchema,
} from '@/lib/validations/family';

/**
 * Family reads and writes on the server.
 *
 * The web app does all of this from the browser with the Supabase client and lets
 * RLS decide (`hooks/queries/use-family.ts`, `use-family-mutations.ts`). That works
 * for a browser because it holds a session; a mobile client holds an access token
 * and cannot talk to Postgres without shipping database credentials.
 *
 * So this is a real implementation rather than a wrapper: there are no Server
 * Actions for create/join/role-change, only for invites. The rules below mirror the
 * RLS policies and `role-rank.ts` rather than inventing a second set — where they
 * could diverge, the stricter reading wins and says so in a comment.
 */

/** Short, human-typeable invite code, e.g. `7F3K-9QRT`. */
const generateInviteCode = (): string => {
  const raw = crypto.randomUUID().replace(/-/g, '').toUpperCase().slice(0, 8);
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
};

export type FamilyMemberView = {
  id: string;
  userId: string;
  role: FamilyMemberRole;
  status: 'invited' | 'active' | 'removed';
  fullName: string | null;
  email: string | null;
  joinedAt: string | null;
};

export type FamilyView = {
  id: string;
  name: string;
  description: string | null;
  currency: string;
  inviteCode: string;
  ownerId: string;
  isActive: boolean;
  myRole: FamilyMemberRole;
  myMembershipId: string;
  members: FamilyMemberView[];
  createdAt: string;
  updatedAt: string;
};

/**
 * The caller's membership, or `null`.
 *
 * One row per user in practice, but the schema allows several, and the web app
 * uses `maybeSingle()`. Returning the oldest active membership keeps behaviour
 * identical instead of throwing on a user who is somehow in two families.
 */
export const findMyMembership = async (userId: string) => {
  const [row] = await db
    .select({
      membershipId: familyMembers.id,
      familyId: familyMembers.familyId,
      role: familyMembers.role,
    })
    .from(familyMembers)
    .where(and(eq(familyMembers.userId, userId), eq(familyMembers.status, 'active')))
    .orderBy(asc(familyMembers.createdAt))
    .limit(1);

  return row ?? null;
};

/** Throws `ForbiddenError` unless the caller is an active member of the family. */
export const assertMember = async (userId: string, familyId: string) => {
  const [row] = await db
    .select({ id: familyMembers.id, role: familyMembers.role })
    .from(familyMembers)
    .where(
      and(
        eq(familyMembers.familyId, familyId),
        eq(familyMembers.userId, userId),
        eq(familyMembers.status, 'active')
      )
    )
    .limit(1);

  if (!row) throw new ForbiddenError('You are not a member of this family');
  return row;
};

/** Loads a family the caller belongs to, with its members. */
export const findFamily = async (userId: string, familyId: string): Promise<FamilyView> => {
  const membership = await assertMember(userId, familyId);

  const [family] = await db.select().from(families).where(eq(families.id, familyId)).limit(1);
  if (!family) throw new NotFoundError('Family');

  const memberRows = await db
    .select({
      id: familyMembers.id,
      userId: familyMembers.userId,
      role: familyMembers.role,
      status: familyMembers.status,
      joinedAt: familyMembers.joinedAt,
      fullName: profiles.fullName,
      email: profiles.email,
    })
    .from(familyMembers)
    .leftJoin(profiles, eq(familyMembers.userId, profiles.id))
    .where(and(eq(familyMembers.familyId, familyId), ne(familyMembers.status, 'removed')))
    .orderBy(asc(familyMembers.createdAt));

  return {
    id: family.id,
    name: family.name,
    description: family.description,
    currency: family.currency,
    inviteCode: family.inviteCode,
    ownerId: family.ownerId,
    isActive: family.isActive,
    myRole: membership.role,
    myMembershipId: membership.id,
    members: memberRows.map((row) => ({
      id: row.id,
      userId: row.userId,
      role: row.role,
      status: row.status,
      fullName: row.fullName,
      email: row.email,
      joinedAt: row.joinedAt ? row.joinedAt.toISOString() : null,
    })),
    createdAt: family.createdAt.toISOString(),
    updatedAt: family.updatedAt.toISOString(),
  };
};

/**
 * Creates a family and the caller's `owner` membership in one transaction.
 *
 * Both rows or neither. A family with no owner is unreachable: nobody can invite,
 * nobody can promote, and it can only be cleaned up by hand. The browser version
 * makes two separate requests and would leave exactly that behind if the second
 * failed.
 */
export const createFamily = async (
  userId: string,
  input: CreateFamilyInput
): Promise<FamilyView> => {
  const parsed = createFamilySchema.safeParse(input);
  if (!parsed.success)
    throw new ValidationError(parsed.error.issues[0]?.message ?? 'Invalid input');

  const { name, description, currency } = parsed.data;

  const existing = await findMyMembership(userId);
  if (existing) {
    throw new ValidationError('You are already in a family. Leave it before creating another.');
  }

  const familyId = await db.transaction(async (tx) => {
    const [family] = await tx
      .insert(families)
      .values({
        ownerId: userId,
        name,
        description: description ?? null,
        currency,
        inviteCode: generateInviteCode(),
      })
      .returning();

    if (!family) throw new ValidationError('Failed to create family');

    await tx.insert(familyMembers).values({
      familyId: family.id,
      userId,
      role: 'owner',
      status: 'active',
      joinedAt: new Date(),
    });

    await logFamilyActivity(tx, {
      familyId: family.id,
      actorId: userId,
      action: 'family_created',
      targetType: 'family',
      targetId: family.id,
      metadata: { name },
    });

    return family.id;
  });

  return findFamily(userId, familyId);
};

/**
 * Joins a family by invite code.
 *
 * Reimplemented here rather than calling `join_family_by_invite_code`, because that
 * function reads `auth.uid()`. Under a bearer token the database session has no
 * `auth.uid()`, so the RPC would raise `Unauthorized` for a caller who is perfectly
 * authenticated — the same reason the rest of this layer does not lean on
 * `auth.uid()`-based RPCs.
 *
 * The lookup is by code alone and the code is the secret, which is how the RPC
 * behaves too. It is not an enumeration risk: a 4–32 character code with a
 * `unique` index, and a wrong one is a 404.
 */
export const joinFamily = async (userId: string, input: JoinFamilyInput): Promise<FamilyView> => {
  const parsed = joinFamilySchema.safeParse(input);
  if (!parsed.success)
    throw new ValidationError(parsed.error.issues[0]?.message ?? 'Invalid input');

  const [family] = await db
    .select()
    .from(families)
    .where(and(eq(families.inviteCode, parsed.data.inviteCode), eq(families.isActive, true)))
    .limit(1);

  if (!family) throw new NotFoundError('Family with that invite code');

  const [existing] = await db
    .select({ status: familyMembers.status })
    .from(familyMembers)
    .where(and(eq(familyMembers.familyId, family.id), eq(familyMembers.userId, userId)))
    .limit(1);

  if (existing?.status === 'active') {
    throw new ValidationError('You are already a member of this family');
  }

  await db
    .insert(familyMembers)
    .values({
      familyId: family.id,
      userId,
      role: 'member',
      status: 'active',
      joinedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [familyMembers.familyId, familyMembers.userId],
      set: { role: 'member', status: 'active', joinedAt: new Date(), updatedAt: new Date() },
    });

  await logFamilyActivity(db, {
    familyId: family.id,
    actorId: userId,
    action: 'member_joined',
    targetType: 'member',
    targetId: userId,
  });

  return findFamily(userId, family.id);
};

/** Updates name/description/currency. Requires role ≥ `admin`. */
export const updateFamily = async (
  userId: string,
  familyId: string,
  input: { name?: string; description?: string | null; currency?: string }
): Promise<FamilyView> => {
  const membership = await assertMember(userId, familyId);
  if (!canManageFamily(membership.role)) {
    throw new ForbiddenError('Only an owner or admin can change family details');
  }

  const patch: Record<string, unknown> = { updatedAt: new Date() };
  if (input.name !== undefined) patch.name = input.name;
  if (input.description !== undefined) patch.description = input.description;
  if (input.currency !== undefined) patch.currency = input.currency;

  await db.update(families).set(patch).where(eq(families.id, familyId));

  await logFamilyActivity(db, {
    familyId,
    actorId: userId,
    action: 'family_updated',
    targetType: 'family',
    targetId: familyId,
    metadata: patch,
  });

  return findFamily(userId, familyId);
};

/**
 * Changes a member's role. Requires role ≥ `admin`.
 *
 * Two things are refused that a naive implementation allows:
 *
 *   - promoting anyone to `owner`, because ownership transfer is a separate flow
 *     and a silent one would leave two owners;
 *   - changing the owner's role at all, for the same reason. An admin demoting the
 *     owner locks them out of their own family.
 */
export const updateMemberRole = async (
  userId: string,
  familyId: string,
  input: UpdateMemberRoleInput
): Promise<FamilyMemberView> => {
  const parsed = updateMemberRoleSchema.safeParse(input);
  if (!parsed.success)
    throw new ValidationError(parsed.error.issues[0]?.message ?? 'Invalid input');

  const membership = await assertMember(userId, familyId);
  if (!canManageFamily(membership.role)) {
    throw new ForbiddenError('Only an owner or admin can change roles');
  }

  const [target] = await db
    .select({ id: familyMembers.id, userId: familyMembers.userId, role: familyMembers.role })
    .from(familyMembers)
    .where(and(eq(familyMembers.id, parsed.data.memberId), eq(familyMembers.familyId, familyId)))
    .limit(1);

  if (!target) throw new NotFoundError('Family member');

  if (target.role === 'owner') {
    throw new ForbiddenError('The owner’s role cannot be changed');
  }

  await db
    .update(familyMembers)
    .set({ role: parsed.data.role, updatedAt: new Date() })
    .where(eq(familyMembers.id, target.id));

  await logFamilyActivity(db, {
    familyId,
    actorId: userId,
    action: 'member_role_changed',
    targetType: 'member',
    targetId: target.userId,
    metadata: { from: target.role, to: parsed.data.role },
  });

  const [updated] = await db
    .select({
      id: familyMembers.id,
      userId: familyMembers.userId,
      role: familyMembers.role,
      status: familyMembers.status,
      joinedAt: familyMembers.joinedAt,
      fullName: profiles.fullName,
      email: profiles.email,
    })
    .from(familyMembers)
    .leftJoin(profiles, eq(familyMembers.userId, profiles.id))
    .where(eq(familyMembers.id, target.id))
    .limit(1);

  if (!updated) throw new NotFoundError('Family member');

  return {
    id: updated.id,
    userId: updated.userId,
    role: updated.role,
    status: updated.status,
    fullName: updated.fullName,
    email: updated.email,
    joinedAt: updated.joinedAt ? updated.joinedAt.toISOString() : null,
  };
};

/**
 * Removes a member, soft.
 *
 * Sets `status: 'removed'` rather than deleting: the row is referenced by
 * transactions and by the activity log, and a hard delete would either cascade the
 * user's financial history away or orphan it.
 *
 * A member may always remove themselves (leaving), regardless of role. Removing
 * somebody else needs role ≥ `admin`. The owner cannot be removed by anyone; the
 * family would be left with no one who can administer it.
 */
export const removeMember = async (
  userId: string,
  familyId: string,
  memberId: string
): Promise<{ memberId: string; status: 'removed' }> => {
  const membership = await assertMember(userId, familyId);

  const [target] = await db
    .select({ id: familyMembers.id, userId: familyMembers.userId, role: familyMembers.role })
    .from(familyMembers)
    .where(and(eq(familyMembers.id, memberId), eq(familyMembers.familyId, familyId)))
    .limit(1);

  if (!target) throw new NotFoundError('Family member');

  const self = target.userId === userId;
  if (!self && !canManageFamily(membership.role)) {
    throw new ForbiddenError('Only an owner or admin can remove another member');
  }

  if (target.role === 'owner') {
    throw new ForbiddenError('The owner cannot be removed from the family');
  }

  await db
    .update(familyMembers)
    .set({ status: 'removed', updatedAt: new Date() })
    .where(eq(familyMembers.id, target.id));

  await logFamilyActivity(db, {
    familyId,
    actorId: userId,
    action: self ? 'member_left' : 'member_removed',
    targetType: 'member',
    targetId: target.userId,
  });

  return { memberId: target.id, status: 'removed' };
};

/** True when the caller may write family-scoped financial data. */
export const canWriteFamily = async (userId: string, familyId: string): Promise<boolean> => {
  const [row] = await db
    .select({ role: familyMembers.role })
    .from(familyMembers)
    .where(
      and(
        eq(familyMembers.familyId, familyId),
        eq(familyMembers.userId, userId),
        eq(familyMembers.status, 'active')
      )
    )
    .limit(1);

  return row ? canWriteFamilyData(row.role) : false;
};

/**
 * Deletes a family. Owner only.
 *
 * What survives is the whole design of this function, so it is worth stating:
 *
 *   - **Financial history survives.** Accounts, transactions, budgets, loans,
 *     notifications, subscriptions and AI conversations all reference
 *     `families.id` with `ON DELETE SET NULL`, so each row detaches and reverts to
 *     being personal to whoever owned it. `loans` was the exception until migration
 *     `0021`, which changed its cascade to `set null`; before that, deleting a
 *     family silently destroyed its members' loan and EMI history.
 *   - **Membership does not.** `family_members`, `family_invites` and
 *     `family_activity_log` cascade, because a membership row without a family is
 *     meaningless and an invite to a deleted family is a dead link.
 *   - **The family row itself is hard-deleted.** There is nothing to soft-delete
 *     for: `is_active` exists, but leaving a deactivated family behind means its
 *     invite code stays reserved and its name stays taken in a way no screen
 *     explains.
 *
 * Deliberately not a soft delete, and deliberately not reversible. The caller has
 * to be the owner, not merely an admin: an admin can manage members and settings,
 * but destroying the container everyone else's rows hang off is the owner's call.
 *
 * One consequence worth naming rather than hiding: a member who had family-scoped
 * rows now owns them personally. Their dashboard total does not change, because it
 * already included those rows, but the rows are no longer visible to the rest of
 * the family, which no longer exists.
 */
export const deleteFamily = async (
  userId: string,
  familyId: string
): Promise<{ id: string; deleted: true }> => {
  const membership = await assertMember(userId, familyId);

  if (membership.role !== 'owner') {
    throw new ForbiddenError('Only the owner can delete a family');
  }

  /**
   * The log entry and the delete are one transaction.
   *
   * The entry does not survive: `family_activity_log` cascades with the family, so
   * the row is gone by the time the transaction commits. It is written anyway so the
   * delete leaves a trace in a statement log and so the action is representable in
   * the schema. A reader looking for this row afterwards will not find it, which is
   * correct - there is no family left whose log it belongs to.
   */
  await db.transaction(async (tx) => {
    await logFamilyActivity(tx, {
      familyId,
      actorId: userId,
      action: 'family_deleted',
      targetType: 'family',
      targetId: familyId,
    });

    await tx.delete(families).where(eq(families.id, familyId));
  });

  return { id: familyId, deleted: true };
};
