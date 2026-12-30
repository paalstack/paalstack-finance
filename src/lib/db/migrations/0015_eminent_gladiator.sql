CREATE TABLE "idempotency_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"key" text NOT NULL,
	"operation" text NOT NULL,
	"request_hash" text NOT NULL,
	"status" text DEFAULT 'in_progress' NOT NULL,
	"response" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_user_id_profiles_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "idempotency_keys_user_id_key_idx" ON "idempotency_keys" USING btree ("user_id","key");--> statement-breakpoint
CREATE INDEX "idempotency_keys_created_at_idx" ON "idempotency_keys" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "idempotency_keys_user_id_operation_idx" ON "idempotency_keys" USING btree ("user_id","operation");--> statement-breakpoint

-- ── RLS for the replay log ───────────────────────────────────────────────────
-- Rows are written only through the privileged Drizzle connection from a
-- Server Action, never from the browser. Enabling RLS with no policies for
-- `authenticated` means a client-side Supabase call cannot read or forge a
-- replay entry; the service path bypasses RLS as the table owner, same as the
-- other write-path tables.
ALTER TABLE "idempotency_keys" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint

-- A user may read their own keys (useful for debugging a stuck client), and
-- nobody else's. No INSERT/UPDATE/DELETE policy on purpose: the table is
-- server-owned, and the app writes it inside the mutation transaction.
CREATE POLICY "idempotency_keys_select_own" ON "idempotency_keys"
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);
