-- Makes a bare Postgres look enough like Supabase for the migrations to apply.
--
-- The migration chain assumes two things this database does not have: the
-- `authenticated` role that every RLS policy is granted to, and `auth.uid()`,
-- which every policy calls. Without them `pnpm db:migrate` dies on the first
-- policy with `role "authenticated" does not exist`, and the SQL test suites
-- never get a schema to run against.
--
-- Two deliberate choices:
--
--   * `auth.uid()` returns null. A test that sets a session variable and expects
--     RLS to filter rows would need a real implementation, and no test here does
--     that: they connect as the table owner, which bypasses RLS entirely. A
--     function that returns null keeps the policies compilable without implying
--     the tests exercise them.
--   * `anon` and `service_role` are created even though no migration grants to
--     them yet, because `0020` revokes from `anon` and a later migration naming
--     it would fail on a database where the role does not exist.
--
-- Idempotent, so it can run against a service container that is already warm.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
  END IF;
END
$$;

CREATE SCHEMA IF NOT EXISTS auth;

CREATE OR REPLACE FUNCTION auth.uid()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT NULL::uuid;
$$;

CREATE OR REPLACE FUNCTION auth.role()
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT current_setting('role', true);
$$;

GRANT USAGE ON SCHEMA auth TO authenticated, anon, service_role;
