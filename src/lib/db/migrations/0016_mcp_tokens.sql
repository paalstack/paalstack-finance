CREATE TABLE "mcp_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"scopes" text[] DEFAULT ARRAY['read']::text[] NOT NULL,
	"token_prefix" text NOT NULL,
	"token_hash" text NOT NULL,
	"last_used_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_tokens_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "mcp_tokens_scopes_known" CHECK ("mcp_tokens"."scopes" <@ ARRAY['read', 'write']::text[]),
	CONSTRAINT "mcp_tokens_scopes_not_empty" CHECK (array_length("mcp_tokens"."scopes", 1) >= 1),
	CONSTRAINT "mcp_tokens_name_not_blank" CHECK (length(btrim("mcp_tokens"."name")) > 0)
);
--> statement-breakpoint
ALTER TABLE "mcp_tokens" ADD CONSTRAINT "mcp_tokens_user_id_profiles_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_tokens_user_id_idx" ON "mcp_tokens" USING btree ("user_id");
-- ── RLS for MCP credentials ──────────────────────────────────────────────────
-- SELECT-own only. There is deliberately no INSERT, UPDATE or DELETE policy.
--
-- The threat this closes: an INSERT policy for `authenticated` would let any
-- signed-in user write this table directly with their Supabase client, choosing
-- their own `scopes` and `expires_at`. That bypasses every minting rule, and the
-- row would look exactly like a legitimately issued token because it *is* one,
-- just not one the server agreed to. Tokens are minted on the privileged Drizzle
-- connection, which bypasses RLS as the table owner.
--
-- SELECT-own is granted because a user should be able to list their own tokens
-- and see `last_used_at` and `expires_at` without asking the server. They still
-- cannot read `token_hash` usefully: it is a hash, not the credential.
ALTER TABLE "mcp_tokens" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY "mcp_tokens_select_own" ON "mcp_tokens"
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);
