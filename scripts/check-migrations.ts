/**
 * Fails when the database's migration ledger disagrees with the migration files.
 *
 * Why this exists: on 2027-01-02 the production database sat two migrations
 * behind the repo for as long as those migrations had existed. `0018` created the
 * MCP audit trail, and the code that writes to it was already deployed and
 * running. Every MCP tool call succeeded and recorded nothing, because
 * `recordMcpCall` swallows its own errors by design, and nothing anywhere was
 * watching the log it swallowed into. The trail was empty in production while the
 * settings screen had a page to read it.
 *
 * Why hashes and not a count: a count comparison catches "not applied" and misses
 * "edited after apply", which is the worse failure. If a file that already ran is
 * changed, the count still matches while the database no longer has the schema the
 * code expects, and drizzle will not re-run it because it matches on hash. That
 * is not hypothetical here: seven migrations in this repo were edited after they
 * were applied, and the `REVOKE` statements they gained never landed.
 *
 * Usage:
 *   pnpm db:check-migrations
 *
 * Exits 0 when the ledger and the files agree, 1 when they do not, and 2 when the
 * check could not run at all. The distinct code matters: CI must not report a
 * missing secret as schema drift, because those need opposite fixes.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import postgres from 'postgres';

const MIGRATIONS_DIR = join(process.cwd(), 'src/lib/db/migrations');

type LocalMigration = { tag: string; hash: string };

/**
 * `created_at` is `bigint`, and postgres.js hands a bigint back as a string rather
 * than a number. Typing it as `number` compiled fine and then threw
 * `RangeError: Invalid time value` at `new Date(...)` on the failure path, which is
 * the one place that has to stay readable. Parsed explicitly below.
 */
type RemoteMigration = { id: number; hash: string; created_at: string | null };

/**
 * Migrations applied under a hash their file no longer produces.
 *
 * These are historical accidents, verified individually and recorded in
 * `known-divergent.json` next to the migrations. Anything not in that file is
 * reported as drift, including a mismatch on a migration that is not listed.
 */
const readBaseline = (): Map<string, string> => {
  const raw = readFileSync(join(MIGRATIONS_DIR, 'known-divergent.json'), 'utf8');
  const parsed = JSON.parse(raw) as { knownDivergent: Record<string, string> };

  return new Map(Object.entries(parsed.knownDivergent));
};

/**
 * The journal is the source of truth for which files drizzle knows about. A file
 * with no journal entry is never applied by the migrator, so it is a defect in
 * itself rather than a pending migration.
 */
const readJournal = (): Set<string> => {
  const raw = readFileSync(join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf8');
  const parsed = JSON.parse(raw) as { entries: { tag: string }[] };

  return new Set(parsed.entries.map((entry) => entry.tag));
};

/**
 * The hash is `sha256` of the file body exactly as written.
 *
 * Not of a normalised form: the migrator hashes the raw string it read, so any
 * difference in how this reads the file would report every migration as drifted.
 * That is why it reads as utf8 and hashes the string.
 */
const sha256 = (body: string): string => createHash('sha256').update(body).digest('hex');

const readLocal = (): { migrations: LocalMigration[]; unregistered: string[] } => {
  const journal = readJournal();
  const unregistered: string[] = [];

  const migrations = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => {
      const tag = name.slice(0, -'.sql'.length);
      const body = readFileSync(join(MIGRATIONS_DIR, name), 'utf8');

      return { tag, hash: sha256(body) };
    })
    .filter((row) => {
      /**
       * A `.sql` file the journal does not list is reported rather than silently
       * counted. Dropping it here would make the file count match while the
       * migration never runs, which is the exact class of drift this catches.
       */
      if (!journal.has(row.tag)) unregistered.push(row.tag);
      return journal.has(row.tag);
    });

  return { migrations, unregistered };
};

const readRemote = async (url: string): Promise<RemoteMigration[]> => {
  /**
   * `prepare: false` because Supabase's transaction pooler does not support
   * prepared statements, and this must work against the same URL the app uses.
   */
  const sql = postgres(url, { prepare: false, max: 1 });

  try {
    return await sql<RemoteMigration[]>`
      select id, hash, created_at
      from drizzle.__drizzle_migrations
      order by id
    `;
  } finally {
    await sql.end();
  }
};

const main = async (): Promise<void> => {
  const url = process.env.DATABASE_URL;

  if (!url) {
    console.error('ERROR: DATABASE_URL is not set, so the ledger cannot be read.');
    process.exit(2);
  }

  const { migrations: local, unregistered } = readLocal();
  const baseline = readBaseline();

  let remote: RemoteMigration[];
  try {
    remote = await readRemote(url);
  } catch (error) {
    /**
     * A failure to read the ledger is not drift, and reporting it as drift would
     * send whoever reads the CI output to fix the wrong thing.
     */
    const message = error instanceof Error ? error.message : String(error);
    console.error(`ERROR: could not read drizzle.__drizzle_migrations: ${message}`);
    process.exit(2);
  }

  const remoteHashes = new Set(remote.map((row) => row.hash));
  const localHashes = new Set(local.map((row) => row.hash));

  /** In the repo, but no ledger row carries this hash. */
  const pending = local.filter((row) => !remoteHashes.has(row.hash));

  /**
   * In the ledger, but no file produces this hash. Split in two: the ones the
   * baseline explains, and the ones it does not.
   */
  const baselineHashes = new Set(baseline.values());
  const unmatched = remote.filter((row) => !localHashes.has(row.hash));
  const baselined = unmatched.filter((row) => baselineHashes.has(row.hash));
  const unexplained = unmatched.filter((row) => !baselineHashes.has(row.hash));

  console.log(`local files:  ${local.length}`);
  console.log(`ledger rows:  ${remote.length}`);
  console.log(`baselined:    ${baselined.length} (known divergent, see known-divergent.json)`);

  const problems: string[] = [];

  if (unregistered.length > 0) {
    for (const tag of unregistered) {
      problems.push(`${tag} has no entry in meta/_journal.json, so drizzle will never apply it`);
    }
  }

  /**
   * A file whose hash the ledger does not carry, but whose baseline entry says the
   * ledger carries a different one, is already applied. It is not pending: the
   * mismatch is the historical edit, not a missing migration. Reporting it as
   * pending would fail the check forever on an accident that has been accepted.
   */
  const genuinelyPending = pending.filter((row) => {
    const expected = baseline.get(row.tag);
    return expected === undefined || !remoteHashes.has(expected);
  });

  if (genuinelyPending.length > 0) {
    console.log(
      `\nPENDING (in the repo, not applied to this database): ${genuinelyPending.length}`
    );
    for (const row of genuinelyPending) {
      console.log(`  - ${row.tag}  sha256:${row.hash.slice(0, 12)}`);
      problems.push(`${row.tag} is not applied`);
    }
  }

  if (unexplained.length > 0) {
    console.log(
      `\nUNMATCHED (applied here, no file produces this hash, no baseline entry): ${unexplained.length}`
    );
    for (const row of unexplained) {
      const millis = row.created_at === null ? Number.NaN : Number(row.created_at);
      const when = Number.isFinite(millis) ? new Date(millis).toISOString() : 'unknown time';
      console.log(`  - id ${row.id}  sha256:${row.hash.slice(0, 12)}  applied ${when}`);
      problems.push(`ledger id ${row.id} has no matching file`);
    }
    console.log('\n  An edited migration is the usual cause. Editing one that already ran');
    console.log('  means the database never got the change and will not get it: drizzle');
    console.log('  matches on hash, so the edited file is treated as a new migration.');
    console.log('  The fix is a NEW migration carrying the change, never an edit to the');
    console.log('  file that already ran. Do not add it to known-divergent.json.');
  }

  /**
   * A baseline entry whose hash has vanished from the ledger means the migration
   * was re-applied under its current file. That is fine, but the entry is now dead
   * weight and should be removed, so it is reported rather than ignored.
   */
  for (const [tag, hash] of baseline) {
    if (!remoteHashes.has(hash)) {
      console.log(`\nNOTE: the baseline entry for ${tag} no longer matches any ledger row.`);
      console.log('      The migration has been re-applied under its current file, so the');
      console.log('      entry can be removed from known-divergent.json.');
    }
  }

  if (problems.length === 0) {
    console.log('\nOK: every migration file is applied, and every ledger row is accounted for.');
    process.exit(0);
  }

  console.log(`\nFAILED: ${problems.length} problem${problems.length === 1 ? '' : 's'}.`);
  process.exit(1);
};

void main();
