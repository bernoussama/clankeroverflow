-- Operation idempotency for knowledge mutations (plan §3.11): every mutation
-- carries a client-generated operation ID; replays with the same canonical
-- payload return the stored result, the same ID with different content is a
-- conflict. Additive; existing rows are unaffected.
CREATE TABLE IF NOT EXISTS "knowledge_operation" (
	"id" text PRIMARY KEY NOT NULL,
	"operation_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"payload_hash" text NOT NULL,
	"result_json" jsonb NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_operation_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE restrict,
	CONSTRAINT "knowledge_operation_unique" UNIQUE ("operation_id", "workspace_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_operation_workspace_idx" ON "knowledge_operation" ("workspace_id");
--> statement-breakpoint
-- Retraction is a lifecycle state distinct from superseded/reverted: hidden
-- from retrieval, history retained (plan §3.6).
ALTER TABLE "knowledge" DROP CONSTRAINT IF EXISTS "knowledge_status_check";
ALTER TABLE "knowledge" ADD CONSTRAINT "knowledge_status_check" CHECK ("status" IN ('provisional', 'verified', 'needs_revalidation', 'disputed', 'superseded', 'reverted', 'retracted', 'legacy'));
--> statement-breakpoint
ALTER TABLE "knowledge_revision" DROP CONSTRAINT IF EXISTS "knowledge_revision_status_check";
ALTER TABLE "knowledge_revision" ADD CONSTRAINT "knowledge_revision_status_check" CHECK ("status" IN ('provisional', 'verified', 'needs_revalidation', 'disputed', 'superseded', 'reverted', 'retracted', 'legacy'));
