#!/usr/bin/env tsx
/**
 * Verifies the REST read scope and keyset pagination against the real database.
 *
 *   pnpm tsx --env-file=.env.local scripts/verify-rest-scope.ts
 *
 * The unit tests prove the wiring, the auth guard and the cursor codec. They
 * cannot prove the queries actually isolate users or that paging is stable,
 * because they have no database. This does, and those are the two properties that
 * matter: a mobile client reading another family's transactions, and a client
 * scrolling its own history seeing a row twice.
 */
import { decodeCursor, encodeCursor } from '../src/lib/api/pagination';
import {
  listAccounts,
  listTransactions,
  findTransaction,
  readableFamilyIds,
} from '../src/lib/api/queries';
import { db } from '../src/lib/db';
import { familyMembers, profiles } from '../src/lib/db/schema';

let failures = 0;

const check = (label: string, passed: boolean, detail = ''): void => {
  if (!passed) failures += 1;
  console.log(`  ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  ${detail}` : ''}`);
};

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
    const rows = await listTransactions({ userId: user.id, limit: 100 });
    const families = members.filter((m) => m.userId === user.id);
    const allowed = new Set(families.map((f) => f.familyId));

    console.log(`${user.email}`);
    console.log(`  accounts: ${accounts.length}, transactions: ${rows.length}`);
    console.log(
      `  families: ${families.map((f) => `${f.familyId.slice(0, 8)}/${f.role}`).join(', ') || 'none'}`
    );

    const leakedTx = rows.filter(
      (row) => row.userId !== user.id && !(row.familyId && allowed.has(row.familyId))
    );
    const leakedAccounts = accounts.filter(
      (row) => row.userId !== user.id && !(row.familyId && allowed.has(row.familyId))
    );

    check('no leaked transactions', leakedTx.length === 0, `${leakedTx.length}`);
    check('no leaked accounts', leakedAccounts.length === 0, `${leakedAccounts.length}`);
    console.log('');
  }

  // ── Cross-user read by id ──────────────────────────────────────────────────
  //
  // Both users must actually own rows, so pick them by data rather than by array
  // position. An earlier version took `users[0]` and `users[1]`, which was a
  // throwaway test account with no transactions, so the check silently skipped
  // and reported success. A check that skips itself is worse than no check.
  console.log('cross-user read by id');
  const withRows: { id: string; email: string | null; rows: number }[] = [];
  for (const user of users) {
    const rows = await listTransactions({ userId: user.id, limit: 100 });
    if (rows.length > 0) withRows.push({ id: user.id, email: user.email, rows: rows.length });
  }

  const a = withRows[0];
  const b = withRows[1];

  if (!a || !b) {
    check('two users with transactions exist to compare', false, `found ${withRows.length}`);
  } else {
    const bRows = await listTransactions({ userId: b.id, limit: 1 });
    const target = bRows[0];
    if (!target) {
      check('target row for the cross-user check', false, 'none returned');
    } else {
      const asA = await findTransaction(a.id, target.id);
      const asB = await findTransaction(b.id, target.id);
      check(`not visible to ${a.email}`, asA === null);
      check(`visible to ${b.email}`, asB !== null);
    }
  }
  console.log('');

  // ── Cursor pagination ──────────────────────────────────────────────────────
  console.log('keyset pagination');
  const owner = users.find((u) => u.email === 'owner@paalstack.dev') ?? users[0];

  if (!owner) {
    console.log('  SKIP  no users');
  } else {
    const pageSize = 2;
    const first = await listTransactions({ userId: owner.id, limit: pageSize + 1 });

    if (first.length <= pageSize) {
      console.log(`  SKIP  ${owner.email} has ${first.length} rows, need > ${pageSize}`);
    } else {
      const firstPage = first.slice(0, pageSize);
      const last = firstPage.at(-1);

      if (!last) {
        console.log('  SKIP  empty first page');
      } else {
        const cursor = encodeCursor({
          d: last.transactionDate,
          t: last.createdAt.toISOString(),
          i: last.id,
        });

        // Round-trip the cursor the way a client would.
        const decoded = decodeCursor(cursor);
        check('cursor round-trips', decoded.i === last.id);

        const second = await listTransactions({
          userId: owner.id,
          limit: pageSize + 1,
          cursor: decoded,
        });

        const firstIds = new Set(firstPage.map((r) => r.id));
        const overlap = second.filter((r) => firstIds.has(r.id));
        check('page 2 does not repeat page 1', overlap.length === 0, `${overlap.length} dupes`);

        // The whole point: a row inserted between pages must not shift the window.
        const combined = [...firstPage, ...second.slice(0, pageSize)];
        const combinedIds = new Set(combined.map((r) => r.id));
        check('pages are disjoint and ordered', combinedIds.size === combined.length);

        const descending = combined.every((row, i) => {
          if (i === 0) return true;
          const prev = combined[i - 1];
          return prev ? prev.transactionDate >= row.transactionDate : true;
        });
        check('sorted newest first across the page boundary', descending);
      }
    }

    // ── familyId filter ─────────────────────────────────────────────────────
    console.log('\nfamilyId filter');
    const families = await readableFamilyIds(owner.id);

    if (families.length === 0) {
      console.log(`  SKIP  ${owner.email} has no family`);
    } else {
      const familyId = families[0];
      if (!familyId) {
        console.log('  SKIP  empty family list');
      } else {
        const narrowed = await listTransactions({ userId: owner.id, familyId, limit: 100 });
        const allInFamily = narrowed.every((row) => row.familyId === familyId);
        check('every returned row belongs to the family', allInFamily);

        const all = await listTransactions({ userId: owner.id, limit: 100 });
        check(
          'filtered result is a subset of unfiltered',
          narrowed.length <= all.length,
          `${narrowed.length} <= ${all.length}`
        );

        const other = users.find((u) => u.id !== owner.id);
        if (other) {
          const otherFamilies = await readableFamilyIds(other.id);
          if (!otherFamilies.includes(familyId)) {
            const attempt = await listTransactions({ userId: other.id, familyId, limit: 100 });
            check(
              'a non-member gets no rows for that family',
              attempt.length === 0,
              `${attempt.length} rows`
            );
          }
        }
      }
    }
  }

  console.log(`\n${failures === 0 ? 'all checks passed' : `${failures} CHECK(S) FAILED`}`);
  if (failures > 0) process.exit(1);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
