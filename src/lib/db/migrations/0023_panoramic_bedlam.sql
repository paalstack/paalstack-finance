ALTER TABLE "notifications" ADD COLUMN "dedupe_key" text;--> statement-breakpoint
UPDATE "notifications"
SET "dedupe_key" = "data"->>'dedupeKey'
WHERE "dedupe_key" IS NULL AND "data" IS NOT NULL AND "data"->>'dedupeKey' IS NOT NULL;--> statement-breakpoint
-- Real duplicates already exist, and the unique index cannot be created over them.
-- Keeping the oldest unread alert per key is the honest repair: they are the same
-- alert, and the copies are the bug this migration exists to stop.
DELETE FROM "notifications" n
USING "notifications" older
WHERE n."dedupe_key" IS NOT NULL
  AND n."is_read" = false
  AND older."dedupe_key" = n."dedupe_key"
  AND older."is_read" = false
  AND (older."created_at", older."id") < (n."created_at", n."id");--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_dedupe_key_unread_idx" ON "notifications" USING btree ("dedupe_key") WHERE "notifications"."dedupe_key" IS NOT NULL AND "notifications"."is_read" = false;
