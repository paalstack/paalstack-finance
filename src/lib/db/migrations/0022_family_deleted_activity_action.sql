-- Adds `family_deleted` to the family activity vocabulary.
--
-- `deleteFamily` writes this entry and then deletes the family in the same
-- transaction, so the row is removed by the cascade before the transaction commits.
-- It exists so the action is representable and so the delete leaves a trace in a
-- statement log, not so a reader can find it afterwards.
--
-- Note on the enum: Postgres 12 and later allow ALTER TYPE ... ADD VALUE inside a
-- transaction, but the new value cannot be *used* in that same transaction. That is
-- fine here and is not luck - the value is only ever inserted at runtime, by a later
-- request, long after this migration has committed. A future migration that needs to
-- backfill rows with this value in the same transaction that adds it would fail, and
-- would need to be split into two.

ALTER TYPE "public"."family_activity_action" ADD VALUE 'family_deleted';
