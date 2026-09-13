-- Solutions become knowledge of kind `fix` (plan §3.2); old solution IDs
-- stay resolvable as origin aliases. Additive: extends the kind checks.
ALTER TABLE "knowledge" DROP CONSTRAINT IF EXISTS "knowledge_kind_check";
ALTER TABLE "knowledge" ADD CONSTRAINT "knowledge_kind_check" CHECK ("kind" IN ('fix', 'fact', 'decision', 'runbook', 'entity'));
--> statement-breakpoint
ALTER TABLE "knowledge_revision" DROP CONSTRAINT IF EXISTS "knowledge_revision_kind_check";
ALTER TABLE "knowledge_revision" ADD CONSTRAINT "knowledge_revision_kind_check" CHECK ("kind" IN ('fix', 'fact', 'decision', 'runbook', 'entity'));
