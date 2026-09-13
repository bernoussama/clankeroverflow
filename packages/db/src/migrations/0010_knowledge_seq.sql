-- Monotonic commit ordering for the sync feed (plan §3.11): `updated_at` is
-- not commit-ordered, so a concurrent commit could be skipped by an
-- (updatedAt, id) cursor. `seq` is assigned by the sequence and never
-- rewritten; the client cursor is the last applied seq.
ALTER TABLE "knowledge" ADD COLUMN IF NOT EXISTS "seq" bigserial;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_seq_idx" ON "knowledge" ("seq");
