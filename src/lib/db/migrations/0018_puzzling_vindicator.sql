CREATE TABLE "mcp_audit_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_id" uuid,
	"tool" text NOT NULL,
	"mutating" boolean NOT NULL,
	"outcome" text NOT NULL,
	"error_code" text,
	"error_message" text,
	"duration_ms" integer NOT NULL,
	"args" jsonb,
	"result" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_audit_log_outcome_known" CHECK ("mcp_audit_log"."outcome" in ('success', 'error')),
	CONSTRAINT "mcp_audit_log_duration_non_negative" CHECK ("mcp_audit_log"."duration_ms" >= 0)
);
--> statement-breakpoint
ALTER TABLE "mcp_audit_log" ADD CONSTRAINT "mcp_audit_log_user_id_profiles_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_audit_log" ADD CONSTRAINT "mcp_audit_log_token_id_mcp_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."mcp_tokens"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_audit_log_user_created_idx" ON "mcp_audit_log" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "mcp_audit_log_token_created_idx" ON "mcp_audit_log" USING btree ("token_id","created_at");--> statement-breakpoint
CREATE INDEX "mcp_audit_log_user_mutating_idx" ON "mcp_audit_log" USING btree ("user_id","mutating","created_at");--> statement-breakpoint
-- ── RLS for the MCP audit trail ──────────────────────────────────────────────
-- SELECT-own only, same shape as mcp_tokens and for a stronger reason.
--
-- The threat: an INSERT, UPDATE or DELETE policy for `authenticated` would let a
-- signed-in user rewrite their own history. The whole point of this table is
-- that it records what a credential did, and a user who can delete a row has
-- turned evidence into a suggestion. Rows are written by the server on the
-- privileged Drizzle connection, which bypasses RLS as the table owner.
--
-- SELECT-own is granted because the settings screen shows the user their own
-- trail. It holds no credential: `args` is redacted before insert, and the token
-- is referenced by id, never by value.
ALTER TABLE "mcp_audit_log" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY "mcp_audit_log_select_own" ON "mcp_audit_log"
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);
