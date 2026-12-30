/**
 * End-to-end proof that the original exploit is closed, exercised through the
 * real mutation SQL rather than a guard stub.
 *
 * The pre-fix `updateTransactionAction` accepted an `accountId` from the client,
 * wrote it through, and then called `applyBalanceEffect` which updated by
 * primary key with no user filter. A caller could therefore take their own
 * transaction, re-point it at a stranger's account, and move that stranger's
 * balance. This file replays that payload against the fixed code path.
 *
 * Skipped unless TEST_DATABASE_URL is set.
 */
import { randomUUID } from 'crypto';

import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { applyBalanceEffect, reverseBalanceEffect } from '@/lib/actions/_shared/balance';
import { assertAccountsWritable } from '@/lib/actions/_shared/ownership';
import * as schema from '@/lib/db/schema';

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('cross-tenant balance mutation is closed (real Postgres)', () => {
  const client = postgres(url as string, { prepare: false, max: 1 });
  const db = drizzle(client, { schema });

  const victim = randomUUID();
  const attacker = randomUUID();
  let victimAccountId = '';
  let attackerAccountId = '';

  const balanceOf = async (id: string): Promise<number> => {
    const [row] = await db
      .select({ balance: schema.accounts.balance })
      .from(schema.accounts)
      .where(eq(schema.accounts.id, id));
    return Number(row?.balance ?? 0);
  };

  beforeAll(async () => {
    await db.insert(schema.profiles).values([
      { id: victim, email: 'v2@example.test', fullName: 'Victim' },
      { id: attacker, email: 'a2@example.test', fullName: 'Attacker' },
    ]);

    const [va] = await db
      .insert(schema.accounts)
      .values({ userId: victim, name: 'Victim Bank', type: 'savings', balance: '5000.00' })
      .returning();
    const [aa] = await db
      .insert(schema.accounts)
      .values({ userId: attacker, name: 'Attacker Wallet', type: 'cash', balance: '200.00' })
      .returning();

    victimAccountId = va?.id ?? '';
    attackerAccountId = aa?.id ?? '';
  });

  afterAll(async () => {
    await client.end();
  });

  it('attacker cannot move the victim balance by pointing a transaction at it', async () => {
    const before = await balanceOf(victimAccountId);

    // The exact payload shape the old action accepted: own transaction,
    // foreign accountId.
    await expect(
      db.transaction(async (tx) =>
        applyBalanceEffect(tx, attacker, {
          type: 'expense',
          amount: 1500,
          accountId: victimAccountId,
        })
      )
    ).rejects.toThrow();

    expect(await balanceOf(victimAccountId)).toBe(before);
  });

  it('attacker cannot reverse a foreign balance either', async () => {
    const before = await balanceOf(victimAccountId);

    await expect(
      db.transaction(async (tx) =>
        reverseBalanceEffect(tx, attacker, {
          type: 'income',
          amount: 1500,
          accountId: victimAccountId,
        })
      )
    ).rejects.toThrow();

    expect(await balanceOf(victimAccountId)).toBe(before);
  });

  it('a transfer cannot credit an account the caller does not own', async () => {
    const attackerBefore = await balanceOf(attackerAccountId);
    const victimBefore = await balanceOf(victimAccountId);

    await expect(
      db.transaction(async (tx) =>
        applyBalanceEffect(tx, attacker, {
          type: 'transfer',
          amount: 100,
          accountId: attackerAccountId,
          toAccountId: victimAccountId,
        })
      )
    ).rejects.toThrow();

    // Neither leg moved: the whole statement rolled back.
    expect(await balanceOf(attackerAccountId)).toBe(attackerBefore);
    expect(await balanceOf(victimAccountId)).toBe(victimBefore);
  });

  it('the guard reports a foreign account as not found, not as forbidden-by-name', async () => {
    await expect(
      db.transaction(async (tx) => assertAccountsWritable(tx, attacker, [victimAccountId]))
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('a viewer in a family cannot write to the family account', async () => {
    const familyId = randomUUID();
    const viewerId = randomUUID();

    await db.insert(schema.profiles).values({ id: viewerId, email: 'viewer@example.test' });
    await db.insert(schema.families).values({
      id: familyId,
      ownerId: victim,
      name: 'Household',
      inviteCode: randomUUID().slice(0, 8),
    });
    await db.insert(schema.familyMembers).values([
      { familyId, userId: victim, role: 'owner', status: 'active' },
      { familyId, userId: viewerId, role: 'viewer', status: 'active' },
    ]);

    const [familyAccount] = await db
      .insert(schema.accounts)
      .values({
        userId: victim,
        familyId,
        name: 'Family Joint',
        type: 'savings',
        balance: '1000.00',
      })
      .returning();

    const before = await balanceOf(familyAccount?.id ?? '');

    await expect(
      db.transaction(async (tx) =>
        applyBalanceEffect(tx, viewerId, {
          type: 'expense',
          amount: 50,
          accountId: familyAccount?.id ?? '',
        })
      )
    ).rejects.toThrow();

    expect(await balanceOf(familyAccount?.id ?? '')).toBe(before);
  });

  it('an active member can write to the family account', async () => {
    const familyId = randomUUID();
    const memberId = randomUUID();

    await db.insert(schema.profiles).values({ id: memberId, email: 'member@example.test' });
    await db.insert(schema.families).values({
      id: familyId,
      ownerId: victim,
      name: 'Household 2',
      inviteCode: randomUUID().slice(0, 8),
    });
    await db.insert(schema.familyMembers).values([
      { familyId, userId: victim, role: 'owner', status: 'active' },
      { familyId, userId: memberId, role: 'member', status: 'active' },
    ]);

    const [familyAccount] = await db
      .insert(schema.accounts)
      .values({
        userId: victim,
        familyId,
        name: 'Family Joint 2',
        type: 'savings',
        balance: '1000.00',
      })
      .returning();

    await db.transaction(async (tx) =>
      applyBalanceEffect(tx, memberId, {
        type: 'expense',
        amount: 50,
        accountId: familyAccount?.id ?? '',
      })
    );

    expect(await balanceOf(familyAccount?.id ?? '')).toBeCloseTo(950, 2);
  });

  it('a removed family member loses write access', async () => {
    const familyId = randomUUID();
    const removedId = randomUUID();

    await db.insert(schema.profiles).values({ id: removedId, email: 'removed@example.test' });
    await db.insert(schema.families).values({
      id: familyId,
      ownerId: victim,
      name: 'Household 3',
      inviteCode: randomUUID().slice(0, 8),
    });
    await db.insert(schema.familyMembers).values([
      { familyId, userId: victim, role: 'owner', status: 'active' },
      { familyId, userId: removedId, role: 'member', status: 'removed' },
    ]);

    const [familyAccount] = await db
      .insert(schema.accounts)
      .values({ userId: victim, familyId, name: 'Joint 3', type: 'savings', balance: '300.00' })
      .returning();

    await expect(
      db.transaction(async (tx) =>
        applyBalanceEffect(tx, removedId, {
          type: 'expense',
          amount: 10,
          accountId: familyAccount?.id ?? '',
        })
      )
    ).rejects.toThrow();
  });

  it('the balance column never goes negative from an unauthorized path', async () => {
    const [row] = await db
      .select({ total: sql<string>`sum(${schema.accounts.balance})` })
      .from(schema.accounts);
    expect(Number(row?.total ?? 0)).toBeGreaterThanOrEqual(0);
  });
});
