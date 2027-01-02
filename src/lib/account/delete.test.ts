// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Closing an account.
 *
 * Every test here exists because a wrong answer deletes somebody's money records or,
 * worse, keeps charging their card. The three that matter most:
 *
 *   - a live subscription that cannot be cancelled blocks the delete, because deleting
 *     the account while the card is still billed is the worst outcome available;
 *   - an owner of a shared family is refused, because the `families` FK cascades and
 *     would take a relative's whole ledger with it;
 *   - auth is deleted before the profile, because the reverse leaves a working login
 *     that silently recreates an empty account on next sign-in.
 */

const selectMock = vi.fn();
const deleteMock = vi.fn();
const updateMock = vi.fn();
const insertMock = vi.fn();
const transactionMock = vi.fn();

/**
 * A Drizzle-shaped stub.
 *
 * The real query builder is chainable and *thenable*: `await db.select().from(x).where(y)`
 * resolves without a terminal `.limit()`. The first version of this mock was not
 * thenable, so every query ending at `.where()` handed back the builder object and the
 * function under test died on `for...of` over a non-iterable. Faking the thenability is
 * the whole point of the stub; without it these tests exercise the mock, not the code.
 *
 * `then` calls `selectMock` exactly once per awaited query, so each one consumes one
 * queued result.
 */
vi.mock('@/lib/db', () => {
  const selectChain = (): unknown => {
    const builder: Record<string, unknown> = {};
    builder.from = () => builder;
    builder.innerJoin = () => builder;
    builder.where = () => builder;
    builder.limit = (...args: unknown[]) => Promise.resolve(selectMock(...args));
    builder.then = (resolve: (value: unknown) => void, reject: (reason: unknown) => void) =>
      Promise.resolve(selectMock()).then(resolve, reject);
    return builder;
  };

  const writeChain = (): unknown => {
    const builder: Record<string, unknown> = {};
    builder.set = (...args: unknown[]) => {
      updateMock(...args);
      return builder;
    };
    builder.where = () => Promise.resolve(undefined);
    builder.values = (...args: unknown[]) => ({
      returning: () => Promise.resolve(insertMock(...args)),
      then: (resolve: (value: unknown) => void) =>
        Promise.resolve(insertMock(...args)).then(resolve),
    });
    return builder;
  };

  const db = {
    select: () => selectChain(),
    delete: (table: unknown) => ({
      where: (...args: unknown[]) => Promise.resolve(deleteMock(table, ...args)),
    }),
    update: () => writeChain(),
    insert: () => writeChain(),
    transaction: (fn: (tx: unknown) => Promise<unknown>) => transactionMock(fn) as Promise<unknown>,
  };

  return { db };
});

const deleteAuthUserMock = vi.fn();
vi.mock('@/lib/supabase/admin', () => ({
  createAdminSupabaseClient: () => ({
    auth: { admin: { deleteUser: (...args: unknown[]) => deleteAuthUserMock(...args) } },
  }),
}));

const isBillingEnabledMock = vi.fn();
const cancelSubscriptionMock = vi.fn();
vi.mock('@/lib/billing', () => ({
  isBillingEnabled: () => isBillingEnabledMock(),
  getRazorpayClient: () => ({
    subscriptions: { cancel: (...args: unknown[]) => cancelSubscriptionMock(...args) },
  }),
}));

const { deleteUserAccount } = await import('./delete');

const USER_ID = '11111111-1111-4111-8111-111111111111';
const HEIR_ID = '33333333-3333-4333-8333-333333333333';
const FAMILY_ID = '44444444-4444-4444-8444-444444444444';

/**
 * Sequences the `select` results.
 *
 * The function under test issues its reads in a fixed order: profile, subscription,
 * owned families, then per-family member counts, then memberships. Each test supplies
 * only the reads it cares about and the rest default to empty.
 */
type SelectStep = unknown[];

const queueSelects = (...steps: SelectStep[]) => {
  selectMock.mockReset();
  for (const step of steps) selectMock.mockReturnValueOnce(Promise.resolve(step));
  selectMock.mockReturnValue(Promise.resolve([]));
};

/**
 * Asserts a refusal and narrows the union.
 *
 * Replaces the `if (!result.deleted) expect(...)` pattern this file started with, which
 * the linter flags for a good reason: an assertion inside a branch silently passes when
 * the branch is not taken, and the branch here is exactly the thing under test.
 */
const expectRefusal = (
  result: Awaited<ReturnType<typeof deleteUserAccount>>
): Extract<typeof result, { deleted: false }>['refusal'] => {
  expect(result.deleted).toBe(false);
  if (result.deleted) throw new Error('expected the delete to be refused, but it succeeded');
  return result.refusal;
};

const expectDeleted = (
  result: Awaited<ReturnType<typeof deleteUserAccount>>
): Extract<typeof result, { deleted: true }> => {
  expect(result.deleted).toBe(true);
  if (!result.deleted)
    throw new Error(`expected the delete to succeed, refused: ${result.refusal.code}`);
  return result;
};

/**
 * The table name off a Drizzle table object.
 *
 * Read through the `drizzle:Name` symbol, which is how Drizzle identifies a table. Cast
 * to a record of unknowns first: stringifying the table itself would produce
 * `[object Object]` and quietly make every comparison pass.
 */
const tableName = (table: unknown): string => {
  if (typeof table !== 'object' || table === null) return '';
  const value = (table as Record<symbol, unknown>)[Symbol.for('drizzle:Name')];
  return typeof value === 'string' ? value : '';
};

describe('deleteUserAccount', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    deleteMock.mockResolvedValue(undefined);
    updateMock.mockReturnValue(undefined);
    insertMock.mockResolvedValue([{ id: 'row' }]);
    transactionMock.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        update: () => ({ set: () => ({ where: () => Promise.resolve() }) }),
        insert: () => ({ values: () => Promise.resolve() }),
        select: () => ({ from: () => ({ where: () => Promise.resolve([]) }) }),
      })
    );
    deleteAuthUserMock.mockResolvedValue({ error: null });
    isBillingEnabledMock.mockReturnValue(true);
    cancelSubscriptionMock.mockResolvedValue(undefined);
  });

  it('refuses when there is no profile, rather than reporting a successful delete', async () => {
    queueSelects([]);

    const result = await deleteUserAccount(USER_ID);

    expect(expectRefusal(result).code).toBe('NOT_FOUND');
    expect(deleteAuthUserMock).not.toHaveBeenCalled();
  });

  it('deletes the auth user before the profile, so no orphaned login survives', async () => {
    queueSelects([{ id: USER_ID }], [], [], []);

    const order: string[] = [];

    deleteAuthUserMock.mockImplementation(async () => {
      order.push('auth');
      return { error: null };
    });

    /**
     * The MCP token delete runs first and is not what this asserts. Only the delete
     * against `profiles` has to come after auth, because that is the one whose
     * cascade removes the data while the login still works.
     */
    deleteMock.mockImplementation(async (table: unknown) => {
      order.push(`delete:${tableName(table)}`);
      return undefined;
    });

    const result = await deleteUserAccount(USER_ID);

    expectDeleted(result);

    const authIndex = order.indexOf('auth');
    const profileIndex = order.indexOf('delete:profiles');

    expect(authIndex).toBeGreaterThanOrEqual(0);
    expect(profileIndex).toBeGreaterThan(authIndex);
  });

  it('blocks the delete when a live subscription cannot be cancelled', async () => {
    queueSelects(
      [{ id: USER_ID }],
      [{ providerSubscriptionId: 'sub_123', status: 'active', plan: 'pro' }],
      [],
      []
    );
    cancelSubscriptionMock.mockRejectedValue(new Error('razorpay is down'));

    const result = await deleteUserAccount(USER_ID);

    const refusal = expectRefusal(result);

    expect(refusal.code).toBe('BILLING_CANCEL_FAILED');
    // The message has to name the money, because that is the consequence.
    expect(refusal.message).toContain('card');
    expect(deleteAuthUserMock).not.toHaveBeenCalled();
  });

  it('refuses to delete a paid account when billing keys are missing', async () => {
    queueSelects(
      [{ id: USER_ID }],
      [{ providerSubscriptionId: 'sub_123', status: 'active', plan: 'pro' }],
      [],
      []
    );
    isBillingEnabledMock.mockReturnValue(false);

    const result = await deleteUserAccount(USER_ID);

    expect(expectRefusal(result).code).toBe('BILLING_CANCEL_FAILED');
    expect(deleteAuthUserMock).not.toHaveBeenCalled();
  });

  it('cancels a live subscription immediately, not at period end', async () => {
    queueSelects(
      [{ id: USER_ID }],
      [{ providerSubscriptionId: 'sub_123', status: 'active', plan: 'pro' }],
      [],
      []
    );

    await deleteUserAccount(USER_ID);

    // `false` is cancel-now. `true` would leave a closed account billed to period end.
    expect(cancelSubscriptionMock).toHaveBeenCalledWith('sub_123', false);
  });

  it('does not call the provider for a free account', async () => {
    queueSelects(
      [{ id: USER_ID }],
      [{ providerSubscriptionId: null, status: 'active', plan: 'free' }],
      [],
      []
    );

    await deleteUserAccount(USER_ID);

    expect(cancelSubscriptionMock).not.toHaveBeenCalled();
  });

  it('refuses an owner of a shared family instead of cascading their ledger away', async () => {
    queueSelects(
      [{ id: USER_ID }],
      [],
      [{ id: FAMILY_ID, name: 'The household' }],
      [{ userId: HEIR_ID }]
    );

    const result = await deleteUserAccount(USER_ID);

    const refusal = expectRefusal(result);

    expect(refusal.code).toBe('OWNS_SHARED_FAMILY');
    expect(refusal.blockedFamilies?.[0]?.name).toBe('The household');
    expect(refusal.blockedFamilies?.[0]?.memberCount).toBe(1);
    expect(deleteAuthUserMock).not.toHaveBeenCalled();
  });

  it('allows an owner to delete when they are the only member', async () => {
    queueSelects([{ id: USER_ID }], [], [{ id: FAMILY_ID, name: 'Just me' }], []);

    /**
     * Nobody else is in the family, so the cascade takes nothing but the user's own
     * rows. Asserted through the helper and also directly, because `expectDeleted`
     * contains the `expect` and the linter cannot see through a call to know that.
     */
    const result = await deleteUserAccount(USER_ID);
    expect(result.deleted).toBe(true);
    expectDeleted(result);
  });

  it('hands the family over when a valid successor is named', async () => {
    queueSelects(
      [{ id: USER_ID }],
      [],
      [{ id: FAMILY_ID, name: 'The household' }],
      [{ userId: HEIR_ID }],
      [{ familyId: FAMILY_ID }]
    );

    const result = await deleteUserAccount(USER_ID, { handOverOwnedFamiliesTo: HEIR_ID });

    expectDeleted(result);
    expect(transactionMock).toHaveBeenCalled();
  });

  it('refuses a successor who is not a member of the family', async () => {
    queueSelects(
      [{ id: USER_ID }],
      [],
      [{ id: FAMILY_ID, name: 'The household' }],
      [{ userId: HEIR_ID }]
    );

    const result = await deleteUserAccount(USER_ID, {
      handOverOwnedFamiliesTo: '99999999-9999-4999-8999-999999999999',
    });

    expect(expectRefusal(result).code).toBe('OWNS_SHARED_FAMILY');
  });

  it('leaves a shared family it does not own instead of deleting it', async () => {
    /**
     * Read order: profile, subscription, owned families, then - because no family is
     * owned - straight to memberships, then the owner of each membership.
     */
    queueSelects([{ id: USER_ID }], [], [], [{ familyId: FAMILY_ID }], [{ ownerId: HEIR_ID }]);

    const result = await deleteUserAccount(USER_ID);

    expect(expectDeleted(result).familiesLeft).toBe(1);
  });

  it('reports a failed auth delete as a refusal and keeps the account intact', async () => {
    queueSelects([{ id: USER_ID }], [], [], []);
    deleteAuthUserMock.mockResolvedValue({ error: { message: 'user not found upstream' } });

    const result = await deleteUserAccount(USER_ID);

    const refusal = expectRefusal(result);

    expect(refusal.code).toBe('AUTH_DELETE_FAILED');
    expect(refusal.message).toContain('user not found upstream');
    /**
     * No delete against `profiles`. The MCP token delete already ran and is fine - the
     * tokens are gone either way, which is the safe direction - but the profile row has
     * to survive, because deleting it while the login still works leaves a sign-in that
     * silently recreates an empty account.
     */
    const deletedTables = deleteMock.mock.calls.map((call) => tableName(call[0]));
    expect(deletedTables).not.toContain('profiles');
  });
});
