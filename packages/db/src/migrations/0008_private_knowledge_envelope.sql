-- Private workspace/repository knowledge envelopes. Content, evidence, and
-- links are append-only records; the envelope is only the current projection.
CREATE TABLE IF NOT EXISTS "knowledge" (
	"id" text PRIMARY KEY NOT NULL,
	"origin_id" text,
	"workspace_id" text DEFAULT 'default' NOT NULL,
	"scope" text DEFAULT 'workspace' NOT NULL,
	"repository_id" text,
	"kind" text NOT NULL,
	"status" text DEFAULT 'provisional' NOT NULL,
	"title" text NOT NULL,
	"summary" text,
	"current_revision" integer DEFAULT 1 NOT NULL,
	"source_digest" text NOT NULL,
	"source_ref" text,
	"source_validity" text DEFAULT 'unknown' NOT NULL,
	"source_observed_at" timestamp with time zone,
	"source_valid_from" timestamp with time zone,
	"source_valid_until" timestamp with time zone,
	"source_checked_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE restrict,
	CONSTRAINT "knowledge_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "user"("id") ON DELETE set null,
	CONSTRAINT "knowledge_kind_check" CHECK ("kind" IN ('fact', 'decision', 'runbook', 'entity')),
	CONSTRAINT "knowledge_status_check" CHECK ("status" IN ('provisional', 'verified', 'needs_revalidation', 'disputed', 'superseded', 'reverted', 'legacy')),
	CONSTRAINT "knowledge_scope_check" CHECK ("scope" IN ('workspace', 'repository')),
	CONSTRAINT "knowledge_repository_scope_check" CHECK ("scope" = 'workspace' OR "repository_id" IS NOT NULL),
	CONSTRAINT "knowledge_source_validity_check" CHECK ("source_validity" IN ('unknown', 'valid', 'stale', 'invalid')),
	CONSTRAINT "knowledge_current_revision_check" CHECK ("current_revision" > 0),
	CONSTRAINT "knowledge_source_window_check" CHECK ("source_valid_until" IS NULL OR "source_valid_from" IS NULL OR "source_valid_until" >= "source_valid_from")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_workspace_idx" ON "knowledge" ("workspace_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_workspace_scope_idx" ON "knowledge" ("workspace_id", "scope");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_workspace_repository_idx" ON "knowledge" ("workspace_id", "repository_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_workspace_kind_status_idx" ON "knowledge" ("workspace_id", "kind", "status");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "knowledge_workspace_origin_unique" ON "knowledge" ("workspace_id", "origin_id");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "knowledge_revision" (
	"id" text PRIMARY KEY NOT NULL,
	"knowledge_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"revision" integer NOT NULL,
	"scope" text NOT NULL,
	"repository_id" text,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"title" text NOT NULL,
	"summary" text,
	"content" jsonb NOT NULL,
	"provenance" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source_digest" text NOT NULL,
	"source_ref" text,
	"source_validity" text DEFAULT 'unknown' NOT NULL,
	"source_observed_at" timestamp with time zone,
	"source_valid_from" timestamp with time zone,
	"source_valid_until" timestamp with time zone,
	"source_checked_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_revision_knowledge_id_knowledge_id_fk" FOREIGN KEY ("knowledge_id") REFERENCES "knowledge"("id") ON DELETE cascade,
	CONSTRAINT "knowledge_revision_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE restrict,
	CONSTRAINT "knowledge_revision_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "user"("id") ON DELETE set null,
	CONSTRAINT "knowledge_revision_number_check" CHECK ("revision" > 0),
	CONSTRAINT "knowledge_revision_kind_check" CHECK ("kind" IN ('fact', 'decision', 'runbook', 'entity')),
	CONSTRAINT "knowledge_revision_status_check" CHECK ("status" IN ('provisional', 'verified', 'needs_revalidation', 'disputed', 'superseded', 'reverted', 'legacy')),
	CONSTRAINT "knowledge_revision_scope_check" CHECK ("scope" IN ('workspace', 'repository')),
	CONSTRAINT "knowledge_revision_repository_scope_check" CHECK ("scope" = 'workspace' OR "repository_id" IS NOT NULL),
	CONSTRAINT "knowledge_revision_source_validity_check" CHECK ("source_validity" IN ('unknown', 'valid', 'stale', 'invalid')),
	CONSTRAINT "knowledge_revision_source_window_check" CHECK ("source_valid_until" IS NULL OR "source_valid_from" IS NULL OR "source_valid_until" >= "source_valid_from")
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "knowledge_revision_knowledge_revision_unique" ON "knowledge_revision" ("knowledge_id", "revision");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_revision_workspace_idx" ON "knowledge_revision" ("workspace_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_revision_knowledge_idx" ON "knowledge_revision" ("knowledge_id");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "knowledge_evidence" (
	"id" text PRIMARY KEY NOT NULL,
	"knowledge_id" text NOT NULL,
	"revision_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"type" text NOT NULL,
	"source_ref" text NOT NULL,
	"source_digest" text NOT NULL,
	"source_validity" text DEFAULT 'unknown' NOT NULL,
	"observed_at" timestamp with time zone,
	"valid_until" timestamp with time zone,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"provenance" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_evidence_knowledge_id_knowledge_id_fk" FOREIGN KEY ("knowledge_id") REFERENCES "knowledge"("id") ON DELETE cascade,
	CONSTRAINT "knowledge_evidence_revision_id_knowledge_revision_id_fk" FOREIGN KEY ("revision_id") REFERENCES "knowledge_revision"("id") ON DELETE cascade,
	CONSTRAINT "knowledge_evidence_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE restrict,
	CONSTRAINT "knowledge_evidence_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "user"("id") ON DELETE set null,
	CONSTRAINT "knowledge_evidence_type_check" CHECK ("type" IN ('observation', 'verification', 'source', 'user_report', 'automated_check')),
	CONSTRAINT "knowledge_evidence_source_validity_check" CHECK ("source_validity" IN ('unknown', 'valid', 'stale', 'invalid'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_evidence_knowledge_idx" ON "knowledge_evidence" ("knowledge_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_evidence_revision_idx" ON "knowledge_evidence" ("revision_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_evidence_workspace_idx" ON "knowledge_evidence" ("workspace_id");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "knowledge_use" (
	"id" text PRIMARY KEY NOT NULL,
	"knowledge_id" text NOT NULL,
	"revision_id" text,
	"workspace_id" text NOT NULL,
	"installation_id" text NOT NULL,
	"episode_id" text,
	"outcome" text NOT NULL,
	"verification_level" text DEFAULT 'medium' NOT NULL,
	"applied_summary" text,
	"verification_evidence" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_use_knowledge_id_knowledge_id_fk" FOREIGN KEY ("knowledge_id") REFERENCES "knowledge"("id") ON DELETE cascade,
	CONSTRAINT "knowledge_use_revision_id_knowledge_revision_id_fk" FOREIGN KEY ("revision_id") REFERENCES "knowledge_revision"("id") ON DELETE set null,
	CONSTRAINT "knowledge_use_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE restrict,
	CONSTRAINT "knowledge_use_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "user"("id") ON DELETE set null,
	CONSTRAINT "knowledge_use_outcome_check" CHECK ("outcome" IN ('decisive', 'partial', 'ineffective')),
	CONSTRAINT "knowledge_use_verification_level_check" CHECK ("verification_level" IN ('high', 'medium'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_use_knowledge_idx" ON "knowledge_use" ("knowledge_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_use_revision_idx" ON "knowledge_use" ("revision_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_use_workspace_idx" ON "knowledge_use" ("workspace_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_use_installation_idx" ON "knowledge_use" ("knowledge_id", "installation_id");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "knowledge_conflict" (
	"id" text PRIMARY KEY NOT NULL,
	"knowledge_id" text NOT NULL,
	"revision_id" text,
	"workspace_id" text NOT NULL,
	"installation_id" text NOT NULL,
	"episode_id" text,
	"reason" text,
	"evidence" text,
	"incompatible" boolean DEFAULT true NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_conflict_knowledge_id_knowledge_id_fk" FOREIGN KEY ("knowledge_id") REFERENCES "knowledge"("id") ON DELETE cascade,
	CONSTRAINT "knowledge_conflict_revision_id_knowledge_revision_id_fk" FOREIGN KEY ("revision_id") REFERENCES "knowledge_revision"("id") ON DELETE set null,
	CONSTRAINT "knowledge_conflict_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE restrict,
	CONSTRAINT "knowledge_conflict_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "user"("id") ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_conflict_knowledge_idx" ON "knowledge_conflict" ("knowledge_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_conflict_revision_idx" ON "knowledge_conflict" ("revision_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_conflict_workspace_idx" ON "knowledge_conflict" ("workspace_id");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "knowledge_link" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"from_knowledge_id" text NOT NULL,
	"to_knowledge_id" text NOT NULL,
	"link_type" text NOT NULL,
	"evidence" text,
	"provenance" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_link_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE restrict,
	CONSTRAINT "knowledge_link_from_knowledge_id_knowledge_id_fk" FOREIGN KEY ("from_knowledge_id") REFERENCES "knowledge"("id") ON DELETE cascade,
	CONSTRAINT "knowledge_link_to_knowledge_id_knowledge_id_fk" FOREIGN KEY ("to_knowledge_id") REFERENCES "knowledge"("id") ON DELETE cascade,
	CONSTRAINT "knowledge_link_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "user"("id") ON DELETE set null,
	CONSTRAINT "knowledge_link_type_check" CHECK ("link_type" IN ('related_to', 'supports', 'contradicts', 'supersedes', 'reverts', 'derived_from', 'references', 'depends_on', 'adapts', 'conflicts_with')),
	CONSTRAINT "knowledge_link_not_self_check" CHECK ("from_knowledge_id" <> "to_knowledge_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "knowledge_link_unique" ON "knowledge_link" ("workspace_id", "from_knowledge_id", "to_knowledge_id", "link_type");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_link_workspace_idx" ON "knowledge_link" ("workspace_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_link_from_idx" ON "knowledge_link" ("from_knowledge_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "knowledge_link_to_idx" ON "knowledge_link" ("to_knowledge_id");
