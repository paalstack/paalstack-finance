CREATE TYPE "public"."statement_batch_status" AS ENUM('preview', 'committed', 'undone', 'failed');--> statement-breakpoint
CREATE TABLE "cashflow_settings" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"family_id" uuid,
	"safety_buffer" numeric(15, 2) DEFAULT '0' NOT NULL,
	"low_balance_threshold" numeric(15, 2) DEFAULT '0' NOT NULL,
	"salary_day" integer,
	"forecast_horizon_days" integer DEFAULT 45 NOT NULL,
	"bounce_warning_days" integer DEFAULT 3 NOT NULL,
	"notify_in_app" boolean DEFAULT true NOT NULL,
	"notify_email" boolean DEFAULT true NOT NULL,
	"notify_push" boolean DEFAULT false NOT NULL,
	"weekly_verdict_enabled" boolean DEFAULT true NOT NULL,
	"verdict_language" text DEFAULT 'en' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "statement_batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"family_id" uuid,
	"account_id" uuid,
	"file_name" text NOT NULL,
	"file_type" text NOT NULL,
	"status" "statement_batch_status" DEFAULT 'preview' NOT NULL,
	"parsed_count" integer DEFAULT 0 NOT NULL,
	"imported_count" integer DEFAULT 0 NOT NULL,
	"duplicate_count" integer DEFAULT 0 NOT NULL,
	"skipped_count" integer DEFAULT 0 NOT NULL,
	"report" jsonb,
	"committed_at" timestamp with time zone,
	"undone_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "push_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"endpoint" text NOT NULL,
	"p256dh" text NOT NULL,
	"auth" text NOT NULL,
	"user_agent" text,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"last_used_at" timestamp with time zone,
	"expired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "weekly_verdicts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"family_id" uuid,
	"week_start" text NOT NULL,
	"language" text DEFAULT 'en' NOT NULL,
	"headline" text NOT NULL,
	"body" text NOT NULL,
	"next_action" text,
	"severity" text DEFAULT 'ok' NOT NULL,
	"facts" jsonb,
	"model" text,
	"generated_by" text DEFAULT 'deterministic' NOT NULL,
	"delivered_in_app" timestamp with time zone,
	"delivered_email" timestamp with time zone,
	"delivered_push" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cashflow_settings" ADD CONSTRAINT "cashflow_settings_user_id_profiles_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cashflow_settings" ADD CONSTRAINT "cashflow_settings_family_id_families_id_fk" FOREIGN KEY ("family_id") REFERENCES "public"."families"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "statement_batches" ADD CONSTRAINT "statement_batches_user_id_profiles_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "statement_batches" ADD CONSTRAINT "statement_batches_family_id_families_id_fk" FOREIGN KEY ("family_id") REFERENCES "public"."families"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "statement_batches" ADD CONSTRAINT "statement_batches_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_user_id_profiles_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weekly_verdicts" ADD CONSTRAINT "weekly_verdicts_user_id_profiles_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weekly_verdicts" ADD CONSTRAINT "weekly_verdicts_family_id_families_id_fk" FOREIGN KEY ("family_id") REFERENCES "public"."families"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cashflow_settings_family_id_idx" ON "cashflow_settings" USING btree ("family_id");--> statement-breakpoint
CREATE INDEX "cashflow_settings_weekly_verdict_idx" ON "cashflow_settings" USING btree ("weekly_verdict_enabled");--> statement-breakpoint
CREATE INDEX "statement_batches_user_id_idx" ON "statement_batches" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "statement_batches_account_id_idx" ON "statement_batches" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "statement_batches_user_id_created_at_idx" ON "statement_batches" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "push_subscriptions_user_id_idx" ON "push_subscriptions" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "push_subscriptions_endpoint_idx" ON "push_subscriptions" USING btree ("endpoint") WHERE "push_subscriptions"."expired_at" IS NULL;--> statement-breakpoint
CREATE INDEX "weekly_verdicts_user_id_idx" ON "weekly_verdicts" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "weekly_verdicts_user_id_week_start_idx" ON "weekly_verdicts" USING btree ("user_id","week_start");--> statement-breakpoint
CREATE UNIQUE INDEX "weekly_verdicts_user_id_week_start_language_idx" ON "weekly_verdicts" USING btree ("user_id","week_start","language");--> statement-breakpoint
-- ── RLS for the PaalMoney tables ─────────────────────────────────────────────
-- Every table below holds something a user would consider private: how much they
-- keep as a buffer, which bank they uploaded a statement from, the browser that
-- receives their alerts, and a paragraph about their money written in their own
-- language. All four are scoped to `user_id = auth.uid()` and nothing else.
--
-- Deliberately no family policy here, unlike transactions and accounts. A family
-- shares a ledger; it does not share the settings row that decides when one
-- member is warned. If a family-level cash-flow view is built later it reads the
-- members' rows through the server, not by widening these policies.
ALTER TABLE "cashflow_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "cashflow_settings_all_own" ON "cashflow_settings"
  FOR ALL TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);
--> statement-breakpoint
ALTER TABLE "statement_batches" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "statement_batches_all_own" ON "statement_batches"
  FOR ALL TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);
--> statement-breakpoint
ALTER TABLE "push_subscriptions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "push_subscriptions_all_own" ON "push_subscriptions"
  FOR ALL TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);
--> statement-breakpoint
ALTER TABLE "weekly_verdicts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "weekly_verdicts_select_own" ON "weekly_verdicts"
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);
--> statement-breakpoint
-- Writes are server-only, from the cron and the generator, which run on the
-- privileged Drizzle connection. No INSERT/UPDATE policy means a signed-in
-- client cannot forge a verdict about itself, which is the one row in this app
-- whose text is generated rather than entered.
CREATE POLICY "weekly_verdicts_update_own" ON "weekly_verdicts"
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);
