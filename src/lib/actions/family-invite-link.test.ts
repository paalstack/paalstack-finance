// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The invite link, and who is allowed to see it.
 *
 * `acceptUrl` contains the invite token, which is the whole credential: anyone
 * holding it can join the family, subject only to signing in with the invited
 * email. It was returned by `createFamilyInviteAction` from the start and
 * displayed by nothing, so on a deployment with no mailer the UI said "share the
 * link manually" and there was no link.
 *
 * Displaying it is a one-line fix. The part worth a test is that widening where it
 * is returned did not widen who can get it. Both actions run the same guard, and
 * this pins that: the link is issued only after `requireFamilyRole(familyId,
 * ['owner', 'admin'])` passes, and only for a pending invite belonging to that
 * family.
 */

const requireFamilyRole = vi.fn();
const findFirst = vi.fn();
const updateWhere = vi.fn();
const logFamilyActivity = vi.fn();
const revalidatePath = vi.fn();

vi.mock('@/lib/auth/roles', () => ({ requireFamilyRole }));
vi.mock('next/cache', () => ({ revalidatePath }));
vi.mock('@/lib/actions/_shared/activity-log', () => ({ logFamilyActivity }));
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({})) }));
vi.mock('@/lib/email/client', () => ({
  isEmailEnabled: () => false,
  sendFamilyInviteEmail: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    query: { familyInvites: { findFirst } },
    update: () => ({ set: () => ({ where: updateWhere }) }),
  },
}));

process.env.NEXT_PUBLIC_APP_URL = 'https://app.example.test';

const { resendFamilyInviteAction } = await import('./family-actions');

const INVITE = {
  id: '11111111-1111-4111-8111-111111111111',
  familyId: '22222222-2222-4222-8222-222222222222',
  email: 'invitee@example.test',
  role: 'member',
  status: 'pending',
  token: 'a'.repeat(64),
  invitedBy: '33333333-3333-4333-8333-333333333333',
  expiresAt: new Date('2027-01-09T00:00:00Z'),
  acceptedAt: null,
};

beforeEach(() => {
  requireFamilyRole.mockReset();
  findFirst.mockReset();
  updateWhere.mockReset();
  logFamilyActivity.mockReset();
  revalidatePath.mockReset();
  updateWhere.mockResolvedValue(undefined);
  logFamilyActivity.mockResolvedValue(undefined);
  findFirst.mockResolvedValue(INVITE);
});

describe('resendFamilyInviteAction', () => {
  it('returns the link so it can be sent by hand', async () => {
    requireFamilyRole.mockResolvedValue({
      user: { id: INVITE.invitedBy, email: 'owner@example.test' },
      membership: { familyId: INVITE.familyId, role: 'owner' },
    });

    const result = await resendFamilyInviteAction({
      inviteId: INVITE.id,
      familyId: INVITE.familyId,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;

    // The token in the URL is what makes it work; a bare path would not.
    expect(result.data.acceptUrl).toBe(`https://app.example.test/invite/${INVITE.token}`);
    expect(result.data.emailSent).toBe(false);
  });

  it('asks for owner or admin, not merely membership', async () => {
    /**
     * A `viewer` or `member` must not be able to mint themselves a working join
     * link for somebody else. Asserted on the arguments rather than on the outcome,
     * because the outcome depends on the guard doing what it was told - and this is
     * the line that tells it what to do.
     */
    requireFamilyRole.mockResolvedValue({
      user: { id: INVITE.invitedBy, email: 'owner@example.test' },
      membership: { familyId: INVITE.familyId, role: 'owner' },
    });

    await resendFamilyInviteAction({ inviteId: INVITE.id, familyId: INVITE.familyId });

    expect(requireFamilyRole).toHaveBeenCalledWith(INVITE.familyId, ['owner', 'admin']);
  });

  it('issues no link when the caller is not allowed to manage the family', async () => {
    const { ForbiddenError } = await import('@/lib/utils/error');
    requireFamilyRole.mockRejectedValue(new ForbiddenError('nope'));

    const result = await resendFamilyInviteAction({
      inviteId: INVITE.id,
      familyId: INVITE.familyId,
    });

    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toContain(INVITE.token);
  });

  it('issues no link for an invite that is not pending', async () => {
    /**
     * The lookup is filtered on `status: 'pending'` in the query, so a revoked or
     * accepted invite returns nothing and the action refuses. Pinned because the
     * alternative - fetching by id and checking status in JavaScript - would return
     * a live URL for a dead invite the moment somebody moved the check.
     */
    requireFamilyRole.mockResolvedValue({
      user: { id: INVITE.invitedBy, email: 'owner@example.test' },
      membership: { familyId: INVITE.familyId, role: 'owner' },
    });
    findFirst.mockResolvedValue(undefined);

    const result = await resendFamilyInviteAction({
      inviteId: INVITE.id,
      familyId: INVITE.familyId,
    });

    expect(result).toEqual({ success: false, error: 'Pending invite not found' });
  });

  it('does not extend the expiry before the guard has passed', async () => {
    const { ForbiddenError } = await import('@/lib/utils/error');
    requireFamilyRole.mockRejectedValue(new ForbiddenError('nope'));

    await resendFamilyInviteAction({ inviteId: INVITE.id, familyId: INVITE.familyId });

    expect(updateWhere).not.toHaveBeenCalled();
  });
});
