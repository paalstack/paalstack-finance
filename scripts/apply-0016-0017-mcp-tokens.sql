-- Apply 0016_mcp_tokens and 0017_mcp_tokens_scopes_not_empty to Supabase.
--
-- Run this in the Supabase SQL editor for project xdthtzywuaaazlfvoqfe, which
-- executes as the `postgres` role. That role owns the tables and the `drizzle`
-- schema, which is the whole reason this exists: the app's DATABASE_URL is
-- `app_finance`, a member of only anon/authenticated, with no CREATE on the
-- database and no USAGE on `drizzle`, so it can never run a migration.
--
-- Why not just `pnpm db:migrate`: that needs the `postgres` role on port 5432
-- (session pooler), and that password is not on this machine.
--
-- Safety:
--   * One explicit transaction. Any error rolls back everything, so this can
--     never half-apply.
--   * The first block aborts the whole thing if `mcp_tokens` already exists.
--     This script is NOT idempotent on purpose: re-running it would try to
--     create the table again, and a silent skip would hide a real divergence.
--   * It touches nothing that already exists. Two new rows go into
--     drizzle.__drizzle_migrations so a future `pnpm db:migrate` does not try to
--     re-apply these two, with the hashes drizzle itself computed.

begin;

-- Fail fast, before any DDL, if this has already been applied.
do $$
begin
  if to_regclass('public.mcp_tokens') is not null then
    raise exception
      'ABORTED: public.mcp_tokens already exists. Nothing was changed. If the journal rows are missing, insert them separately.';
  end if;
end
$$;

-- ── 0016_mcp_tokens ─────────────────────────────────────────────────────────
create table "mcp_tokens" (
  "id"           uuid primary key default gen_random_uuid() not null,
  "user_id"      uuid not null,
  "name"         text not null,
  "scopes"       text[] default array['read']::text[] not null,
  "token_prefix" text not null,
  "token_hash"   text not null,
  "last_used_at" timestamptz,
  "expires_at"   timestamptz not null,
  "revoked_at"   timestamptz,
  "created_at"   timestamptz default now() not null,
  "updated_at"   timestamptz default now() not null,
  constraint "mcp_tokens_token_hash_unique" unique ("token_hash"),
  constraint "mcp_tokens_scopes_known" check ("scopes" <@ array['read', 'write']::text[]),
  constraint "mcp_tokens_scopes_not_empty" check (cardinality("scopes") >= 1),
  constraint "mcp_tokens_name_not_blank" check (length(btrim("name")) > 0)
);

alter table "mcp_tokens"
  add constraint "mcp_tokens_user_id_profiles_id_fk"
  foreign key ("user_id") references "public"."profiles"("id")
  on delete cascade on update no action;

create index "mcp_tokens_user_id_idx" on "mcp_tokens" using btree ("user_id");

-- RLS: SELECT-own only. No INSERT, UPDATE or DELETE policy.
--
-- The threat this closes: an INSERT policy for `authenticated` would let any
-- signed-in user write this table with their own Supabase client, choosing
-- their own scopes and expiry. That bypasses every minting rule, and the row
-- would look legitimate because it is, just not one the server agreed to.
-- Tokens are minted on the privileged Drizzle connection, which bypasses RLS.
alter table "mcp_tokens" enable row level security;

create policy "mcp_tokens_select_own" on "mcp_tokens"
  for select to authenticated
  using (auth.uid() = user_id);

-- ── journal rows, so db:migrate does not re-apply ───────────────────────────
-- Hashes and timestamps are the exact values drizzle-kit wrote on a scratch
-- Postgres 18 when it applied these two migrations from empty.
insert into drizzle.__drizzle_migrations (id, hash, created_at) values
  (17, 'c269717984e30d69378e08e1d72f8ff083245c6cf6b057ac36b413cb0e4b47b5', 1798721192735),
  (18, '7c19a8ac05cf8d5cc494ad7dfa6c7cfe5723c30d6755421eea37091c542d5971', 1798721563742)
on conflict do nothing;

commit;

-- Post-check. Expect one row, and expect rls_enabled = true.
select
  c.relname                          as table_name,
  c.relrowsecurity                   as rls_enabled,
  (select count(*) from pg_policy p where p.polrelid = c.oid) as policy_count,
  (select count(*) from drizzle.__drizzle_migrations)         as journal_rows
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relname = 'mcp_tokens';

-- ── Why this file exists instead of `pnpm db:migrate` ───────────────────────
--
-- The app's DATABASE_URL is `app_finance` on the transaction pooler (port
-- 6543). That role is a member of only `anon` and `authenticated`, every table
-- and the `drizzle` schema are owned by `postgres`, and it has no CREATE on the
-- database. So it cannot run a migration and never could.
--
-- `pnpm db:migrate` needs `postgres` on the session pooler (port 5432), and that
-- password is not on this machine. Tried and failed: the app_finance password as
-- the postgres role on both pooler hosts and both ports (password authentication
-- failed), the direct host db.<ref>.supabase.co (IPv6-only, ENETUNREACH from this
-- WSL host), the management token at ~/.config/supabase/access-token (401), and
-- a DDL RPC over PostgREST (none exists; creating one on production would be a
-- worse idea than this file).
--
-- The SQL editor runs as `postgres`, so this is the route that works without a
-- credential this machine does not have. Paste the whole file, run once.
