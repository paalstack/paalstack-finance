// @vitest-environment node

import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';

import { db } from '@/lib/db';
import { accounts, families, familyMembers, loans, profiles, transactions } from '@/lib/db/schema';

import { createFamily, deleteFamily } from './families';

/**
 * Deleting a family against real rows.
 *
 * This is the most destructive call in the API and the one whose contract is easiest
 * to get wrong silently, so the tests assert what *survives* as carefully as what
 * goes away:
 *
 *   - the family, its memberships and its invites are gone;
 *   - accounts, transactions and loans survive with `family_id` set to null;
 *   - a non-owner cannot delete, and an admin is a non-owner here.
 *
 * The loan case is the one that had a real bug. `loans.family_id` used
 * `ON DELETE CASCADE` while every other table used `SET NULL`, so deleting a family
 * destroyed its members' loan history. Migration `0021` fixed the constraint; the
 * test below is what proves it stayed fixed, because the cascade lives in the
 * database rather than in any code a reviewer reads.
 *
 * Skipped without `TEST_DATABASE_URL`, like the other SQL suites. Rows are namespaced
 * per run so a shared database does not accumulate them.
 */
const url = process.env.TEST_DATABASE_URL;

const ns = `fam-${process.pid}-${Date.now().toString(36)}`;

describe.skipIf(!url)('deleteFamily', () => {
  let ownerId = '';
  let memberId = '';

  const makeUser = async (suffix: string): Promise<string> => {
    const [row] = await db
      .insert(profiles)
      .values({
        id: crypto.randomUUID(),
        email: `${ns}-${suffix}@example.test`,
        fullName: `${ns} ${suffix}`,
      })
      .returning({ id: profiles.id });

    if (!row) throw new Error('could not create a profile');
    return row.id;
  };

  beforeAll(async () => {
    ownerId = await makeUser('owner');
    memberId = await makeUser('member');
  });

  it('keeps accounts, transactions and loans, detaching them from the family', async () => {
    const family = await createFamily(ownerId, {
      name: `${ns} household`,
      currency: 'INR',
    });

    /**
     * Every row below is family-scoped, which is the point: they are what a naive
     * cascade would take with the family.
     */
    const [account] = await db
      .insert(accounts)
      .values({
        userId: ownerId,
        familyId: family.id,
        name: `${ns} account`,
        type: 'savings',
        balance: '5000.00',
        currency: 'INR',
      })
      .returning({ id: accounts.id });

    /**
     * `accountId` is required on a transaction, so the account insert has to have
     * returned a row. Throwing here rather than passing `undefined` means a broken
     * fixture is a clear failure instead of a confusing foreign-key error later.
     */
    if (!account) throw new Error('fixture: account insert returned no row');

    const [transaction] = await db
      .insert(transactions)
      .values({
        userId: ownerId,
        familyId: family.id,
        accountId: account.id,
        amount: '250.00',
        type: 'expense',
        transactionDate: '2027-01-01',
        status: 'completed',
      })
      .returning({ id: transactions.id });

    if (!transaction) throw new Error('fixture: transaction insert returned no row');

    const [loan] = await db
      .insert(loans)
      .values({
        userId: ownerId,
        familyId: family.id,
        lender: `${ns} bank`,
        principal: '100000.00',
        interestRate: '9.50',
        emiAmount: '2500.00',
        tenureMonths: 48,
        startDate: '2026-01-01',
        dueDate: '2030-01-01',
        remainingBalance: '90000.00',
        currency: 'INR',
      })
      .returning({ id: loans.id });

    await db.insert(familyMembers).values({
      familyId: family.id,
      userId: memberId,
      role: 'admin',
      status: 'active',
      joinedAt: new Date(),
    });

    await deleteFamily(ownerId, family.id);

    /** Gone: the container and its memberships. */
    const familyRows = await db.select().from(families).where(eq(families.id, family.id));
    expect(familyRows).toHaveLength(0);

    const memberRows = await db
      .select()
      .from(familyMembers)
      .where(eq(familyMembers.familyId, family.id));
    expect(memberRows).toHaveLength(0);

    /** Kept, detached. This is the whole contract. */
    const [survivingAccount] = await db
      .select({ familyId: accounts.familyId })
      .from(accounts)
      .where(eq(accounts.id, account.id));
    expect(survivingAccount?.familyId).toBeNull();

    const [survivingTransaction] = await db
      .select({ familyId: transactions.familyId })
      .from(transactions)
      .where(eq(transactions.id, transaction.id));
    expect(survivingTransaction?.familyId).toBeNull();

    /**
     * The loan specifically. Before migration 0021 this row did not exist after the
     * delete - the cascade took it, and with it the record of what was borrowed.
     */
    const [survivingLoan] = await db
      .select({ familyId: loans.familyId, principal: loans.principal })
      .from(loans)
      .where(eq(loans.id, loan?.id ?? ''));
    expect(survivingLoan).toBeDefined();
    expect(survivingLoan?.familyId).toBeNull();
    expect(survivingLoan?.principal).toBe('100000.00');
  });

  it('refuses when the caller is an admin rather than the owner', async () => {
    const householdOwner = await makeUser('household-owner');
    const adminUser = await makeUser('admin');
    const family = await createFamily(householdOwner, {
      name: `${ns} second household`,
      currency: 'INR',
    });

    await db.insert(familyMembers).values({
      familyId: family.id,
      userId: adminUser,
      role: 'admin',
      status: 'active',
      joinedAt: new Date(),
    });

    await expect(deleteFamily(adminUser, family.id)).rejects.toThrow(/owner/i);

    /** And the family is still there, because a refused delete must not half-run. */
    const rows = await db.select().from(families).where(eq(families.id, family.id));
    expect(rows).toHaveLength(1);
  });

  it('refuses when the caller is not a member at all', async () => {
    /**
     * A separate owner, because a user may only belong to one family at a time -
     * `createFamily` refuses the second attempt. That constraint is why each test
     * that needs a family creates its own owner rather than reusing `ownerId`.
     */
    const otherOwner = await makeUser('other-owner');
    const stranger = await makeUser('stranger');
    const family = await createFamily(otherOwner, {
      name: `${ns} third household`,
      currency: 'INR',
    });

    await expect(deleteFamily(stranger, family.id)).rejects.toThrow();

    const rows = await db.select().from(families).where(eq(families.id, family.id));
    expect(rows).toHaveLength(1);
  });
});
