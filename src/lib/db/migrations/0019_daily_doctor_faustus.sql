CREATE TABLE "rate_limits" (
	"key" text PRIMARY KEY NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "rate_limits_updated_at_idx" ON "rate_limits" USING btree ("updated_at");
-- ── RLS for the shared rate limiter ──────────────────────────────────────────
-- ENABLE with no policies, which denies every row to every client. The limiter
-- runs on the privileged Drizzle connection and bypasses RLS as the table owner,
-- so it is unaffected.
--
-- Without this, a signed-in user could read the table with their Supabase client
-- and learn which keys exist (whose user id, which IP) and what their counters
-- are. They could also reset their own counter to zero and walk straight through
-- every limit this app enforces. Neither is a leak of financial data, and both
-- defeat the feature, so the table is closed to clients entirely.
ALTER TABLE "rate_limits" ENABLE ROW LEVEL SECURITY;
