#!/usr/bin/env tsx
/**
 * Verifies the REST read scope against the real database.
 *
 *   pnpm tsx --env-file=.env.local scripts/verify-rest-scope.ts
 *
 * The unit tests prove the wiring and the auth guard. They cannot prove the
 * queries actually isolate users, because they have no database. This does, and
 * it is the property that matters: a mobile client reading another family's
 * transactions is the whole failure this layer is built to prevent.
 */
import { listAccounts, listTransactions, findTransaction } from '../src/lib/api/queries';
import { db } from '../src/lib/db';
import { familyMembers, profiles } from '../src/lib/db/schema';

const main = async (): Promise<void> => {
  const users = await db.select({ id: profiles.id, email: profiles.email }).from(profiles);
  const members = await db
    .select({
      familyId: familyMembers.familyId,
      userId: familyMembers.userId,
      role: familyMembers.role,
    })
    .from(familyMembers);

  console.log(`users: ${users.length}, family memberships: ${members.length}\n`);

  for (const user of users) {
    const accounts = await listAccounts(user.id);
    const { items, total } = await listTransactions({ userId: user.id, limit: 100, offset: 0 });
    const families = members.filter((m) => m.userId === user.id);

    console.log(`${user.email}`);
    console.log(
      `  accounts: ${accounts.length} (${accounts.map((a) => a.name).join(', ') || 'none'})`
    );
    console.log(`  transactions: ${total}`);
    console.log(
      `  families: ${families.map((f) => `${f.familyId.slice(0, 8)}/${f.role}`).join(', ') || 'none'}`
    );

    // Every row returned must be owned by this user or filed under a family
    // they belong to. Anything else is a scope leak.
    const allowedFamilies = new Set(families.map((f) => f.familyId));
    const leaked = items.filter(
      (row) => row.userId !== user.id && !(row.familyId && allowedFamilies.has(row.familyId))
    );
    const leakedAccounts = accounts.filter(
      (row) => row.userId !== user.id && !(row.familyId && allowedFamilies.has(row.familyId))
    );

    console.log(
      `  LEAKED transactions: ${leaked.length}${leaked.length ? ` -> ${leaked.map((r) => r.id).join(', ')}` : ''}`
    );
    console.log(
      `  LEAKED accounts:     ${leakedAccounts.length}${leakedAccounts.length ? ` -> ${leakedAccounts.map((r) => r.id).join(', ')}` : ''}`
    );
    console.log('');
  }

  // Cross-user read: user A must not be able to fetch user B's private row by id.
  const [a, b] = users;
  if (a && b) {
    const bTransactions = await listTransactions({ userId: b.id, limit: 1, offset: 0 });
    const target = bTransactions.items[0];
    if (target) {
      const asA = await findTransaction(a.id, target.id);
      const asB = await findTransaction(b.id, target.id);
      console.log(`cross-user fetch of ${target.id.slice(0, 8)}...`);
      console.log(`  as ${a.email}: ${asA ? 'VISIBLE (leak)' : 'not found (correct)'}`);
      console.log(`  as ${b.email}: ${asB ? 'visible (correct)' : 'not found (wrong)'}`);
    } else {
      console.log('no transactions to cross-check; run pnpm db:seed');
    }
  }
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
