/**
 * Integration tests for the write-path guards, run against a real Postgres
 * instance rather than mocks. The point is to prove the exact cross-tenant
 * exploit is closed, not to exercise a stub.
 *
 * Skipped unless TEST_DATABASE_URL is set, so CI without a database stays
 * green:
 *
 *   TEST_DATABASE_URL=postgresql://postgres:test@localhost:55432/finance_test pnpm test
 *
 * The database must already have every migration applied.
 */
import { randomUUID } from 'crypto';

import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import * as schema from '@/lib/db/schema';

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('write-path ownership guards (real Postgres)', () => {
  const client = postgres(url as string, { prepare: false, max: 1 });
  const db = drizzle(client, { schema });

  const victimUser = randomUUID();
  const attackerUser = randomUUID();
  let victimAccount: string;
  let attackerAccount: string;

  beforeAll(async () => {
    await db.insert(schema.profiles).values([
      { id: victimUser, email: 'victim@example.test', fullName: 'Victim' },
      { id: attackerUser, email: 'attacker@example.test', fullName: 'Attacker' },
    ]);

    const [va] = await db
      .insert(schema.accounts)
      .values({ userId: victimUser, name: 'Victim Savings', type: 'savings', balance: '1000.00' })
      .returning();
    const [aa] = await db
      .insert(schema.accounts)
      .values({ userId: attackerUser, name: 'Attacker Cash', type: 'cash', balance: '100.00' })
      .returning();

    victimAccount = va?.id ?? '';
    attackerAccount = aa?.id ?? '';
  });

  afterAll(async () => {
    await client.end();
  });

  const balanceOf = async (accountId: string): Promise<string> => {
    const [row] = await db
      .select({ balance: schema.accounts.balance })
      .from(schema.accounts)
      .where(sql`${schema.accounts.id} = ${accountId}`);
    return row?.balance ?? '';
  };

  it('the victim balance is unchanged by a foreign write attempt', async () => {
    // Attacker's own transaction, re-pointed at the victim's account, which is
    // exactly the payload the old `updateTransactionAction` accepted.
    const { applyBalanceEffect } = await import('@/lib/actions/_shared/balance');

    const before = await balanceOf(victimAccount);

    await expect(
      db.transaction(async (tx) =>
        applyBalanceEffect(tx, attackerUser, {
          type: 'expense',
          amount: 500,
          accountId: victimAccount,
        })
      )
    ).rejects.toThrow();

    const after = await balanceOf(victimAccount);
    expect(after).toBe(before);
  });

  it('the owner can still move their own balance', async () => {
    const { applyBalanceEffect } = await import('@/lib/actions/_shared/balance');

    const before = Number(await balanceOf(attackerAccount));

    await db.transaction(async (tx) =>
      applyBalanceEffect(tx, attackerUser, {
        type: 'expense',
        amount: 25,
        accountId: attackerAccount,
      })
    );

    const after = Number(await balanceOf(attackerAccount));
    expect(after).toBeCloseTo(before - 25, 2);
  });

  it('rejects an account that does not exist with NOT_FOUND semantics', async () => {
    const { assertAccountWritable } = await import('@/lib/actions/_shared/ownership');

    await expect(
      db.transaction(async (tx) => assertAccountWritable(tx, attackerUser, randomUUID()))
    ).rejects.toThrow();
  });

  it('refuses to attach a transaction to another user category', async () => {
    const { assertCategoryUsable } = await import('@/lib/actions/_shared/ownership');

    const [victimCategory] = await db
      .insert(schema.categories)
      .values({ userId: victimUser, name: 'Private', slug: 'private', type: 'expense' })
      .returning();

    await expect(
      db.transaction(async (tx) => assertCategoryUsable(tx, attackerUser, victimCategory?.id ?? ''))
    ).rejects.toThrow();
  });

  it('allows a shared system category', async () => {
    const { assertCategoryUsable } = await import('@/lib/actions/_shared/ownership');

    const [systemCategory] = await db
      .insert(schema.categories)
      .values({
        userId: null,
        name: 'System Food',
        slug: `system-food-${randomUUID().slice(0, 8)}`,
        type: 'expense',
        isSystem: true,
      })
      .returning();

    await expect(
      db.transaction(async (tx) => assertCategoryUsable(tx, attackerUser, systemCategory?.id ?? ''))
    ).resolves.toBeUndefined();
  });

  it('replays the original result when the same idempotency key is retried', async () => {
    const { beginIdempotentOperation, completeIdempotencyKey } =
      await import('@/lib/actions/_shared/idempotency');

    const key = randomUUID();
    const payload = { accountId: attackerAccount, amount: 42 };
    const fakeTxId = randomUUID();

    const first = await db.transaction(async (tx) => {
      const claim = await beginIdempotentOperation<{ id: string }>(tx, {
        userId: attackerUser,
        key,
        operation: 'transaction.create',
        payload,
      });
      expect(claim.replayed).toBe(false);
      await completeIdempotencyKey(tx, {
        userId: attackerUser,
        key,
        response: { id: fakeTxId },
      });
      return claim;
    });

    expect(first.replayed).toBe(false);

    const second = await db.transaction(async (tx) =>
      beginIdempotentOperation<{ id: string }>(tx, {
        userId: attackerUser,
        key,
        operation: 'transaction.create',
        payload,
      })
    );

    expect(second.replayed).toBe(true);
    expect((second as { response: { id: string } }).response.id).toBe(fakeTxId);
  });

  it('rejects the same idempotency key with a different payload', async () => {
    const { beginIdempotentOperation, completeIdempotencyKey } =
      await import('@/lib/actions/_shared/idempotency');

    const key = randomUUID();
    const payload = { accountId: attackerAccount, amount: 10 };

    await db.transaction(async (tx) => {
      await beginIdempotentOperation(tx, {
        userId: attackerUser,
        key,
        operation: 'transaction.create',
        payload,
      });
      await completeIdempotencyKey(tx, {
        userId: attackerUser,
        key,
        response: { id: randomUUID() },
      });
    });

    await expect(
      db.transaction(async (tx) =>
        beginIdempotentOperation(tx, {
          userId: attackerUser,
          key,
          operation: 'transaction.create',
          payload: { accountId: attackerAccount, amount: 999 },
        })
      )
    ).rejects.toThrow();
  });

  it('rolls back the idempotency key when the mutation fails, so a retry can run', async () => {
    const { beginIdempotentOperation } = await import('@/lib/actions/_shared/idempotency');

    const key = randomUUID();

    await expect(
      db.transaction(async (tx) => {
        await beginIdempotentOperation(tx, {
          userId: attackerUser,
          key,
          operation: 'transaction.create',
          payload: { amount: 1 },
        });
        throw new Error('simulated failure after claiming the key');
      })
    ).rejects.toThrow();

    // No orphaned in_progress row: the claim rolled back with the transaction.
    const rows = await db
      .select({ id: schema.idempotencyKeys.id })
      .from(schema.idempotencyKeys)
      .where(sql`${schema.idempotencyKeys.key} = ${key}`);
    expect(rows).toHaveLength(0);

    // And the retry claims cleanly.
    const retry = await db.transaction(async (tx) =>
      beginIdempotentOperation(tx, {
        userId: attackerUser,
        key,
        operation: 'transaction.create',
        payload: { amount: 1 },
      })
    );
    expect(retry.replayed).toBe(false);
  });
});
