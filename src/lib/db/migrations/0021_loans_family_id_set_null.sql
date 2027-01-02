-- Family deletion no longer destroys loan history.
--
-- `loans.family_id` was the only family-scoped foreign key using ON DELETE
-- CASCADE. Every other table (accounts, transactions, budgets, notifications,
-- subscriptions, ai_conversations) uses SET NULL, so deleting a family detaches
-- them and each row reverts to being personal.
--
-- That asymmetry meant deleting a family silently deleted its members' loans and
-- every loan payment hanging off them, while leaving their transactions behind. The
-- loan is the record that proves what was borrowed and what is still owed, so it is
-- the worst row in the schema to lose.
--
-- A family is a sharing container, not the owner of anybody's financial history.
-- Nothing about deleting the container should delete the history.
--
-- Safe to apply: it only widens what survives. No existing row changes, and the
-- constraint is recreated with the same name so `pg_constraint` lookups still work.

ALTER TABLE "loans" DROP CONSTRAINT "loans_family_id_families_id_fk";
--> statement-breakpoint
ALTER TABLE "loans" ADD CONSTRAINT "loans_family_id_families_id_fk" FOREIGN KEY ("family_id") REFERENCES "public"."families"("id") ON DELETE set null ON UPDATE no action;
