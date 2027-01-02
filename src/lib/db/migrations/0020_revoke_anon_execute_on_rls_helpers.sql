-- Close anon's EXECUTE on the SECURITY DEFINER helpers in `public`.
--
-- These five run with the privileges of their owner (postgres) regardless of who
-- calls them. Every function in `public` gets EXECUTE granted explicitly to
-- `anon`, `authenticated` and `service_role` by Supabase's database-level default
-- privileges, so they were reachable by an unauthenticated caller over PostgREST.
--
-- The bodies are not exploitable as written. Each resolves the caller with
-- auth.uid(), which is null for anon, so the membership predicates return false and
-- join_family_by_invite_code raises 'Unauthorized'. The guard lives in the body
-- rather than at the grant, though, and one later edit that drops it would make the
-- function reachable with no second line of defence. The grant is the check that
-- survives that edit.
--
-- `REVOKE ... FROM public` is not sufficient and was the first thing tried: an
-- explicit grant to `anon` survives a revoke from PUBLIC, and the function stayed
-- executable. The revoke has to name the role.
--
-- This should have been part of 0013 and 0014, which carry the same statements.
-- Those files were edited after they had already been applied, so their hashes no
-- longer match the ledger and drizzle will never re-run them. A new migration is the
-- only way to apply a change to a migration that already ran.
--
-- Only revokes here, no grants. Migrations run as `app_finance`, which does not own
-- these functions and therefore cannot grant on them: a `GRANT` line raises
-- "no privileges were granted" as a warning and does nothing, so a revoke/grant pair
-- here would quietly strip access on a database whose grants had been lost. The
-- grants these functions need already exist from 0013/0014 and the Supabase
-- defaults, and `authenticated` and `app_finance` keep EXECUTE either way.
--
-- `rls_auto_enable()` is deliberately left alone: it returns `event_trigger`, and
-- Postgres refuses to invoke an event-trigger function directly, so the grant is not
-- reachable.

revoke execute on function public.is_active_family_member(uuid, uuid) from anon;
--> statement-breakpoint
revoke execute on function public.is_family_owner_or_admin(uuid, uuid) from anon;
--> statement-breakpoint
revoke execute on function public.is_family_owner(uuid, uuid) from anon;
--> statement-breakpoint
revoke execute on function public.join_family_by_invite_code(text) from anon;
--> statement-breakpoint
revoke execute on function public.get_family_invite_by_token(text) from anon;
