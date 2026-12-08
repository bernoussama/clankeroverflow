-- Trust independence comes from the authenticated installation that created a
-- note, not from the caller-supplied source_ref. Backfill from the
-- `agent:<installationId>` default; rows with a custom source_ref stay NULL
-- (unknown author) and are never treated as independently sourced.
ALTER TABLE "knowledge" ADD COLUMN IF NOT EXISTS "author_installation_id" text;
--> statement-breakpoint
UPDATE "knowledge" SET "author_installation_id" = NULLIF(substr("source_ref", 7), '')
WHERE "author_installation_id" IS NULL AND "source_ref" LIKE 'agent:%';
