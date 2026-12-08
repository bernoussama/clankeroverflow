-- Workspace boundary and evidence model. This migration is intentionally
-- additive: existing rows are retained, assigned to the default workspace,
-- and marked legacy instead of being treated as verified.
CREATE TABLE IF NOT EXISTS "workspace" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "workspace_slug_unique" ON "workspace" ("slug");
--> statement-breakpoint
INSERT INTO "workspace" ("id", "slug", "name")
VALUES ('default', 'default', 'Default Workspace')
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint

ALTER TABLE "api_key" ADD COLUMN IF NOT EXISTS "workspace_id" text;
--> statement-breakpoint
UPDATE "api_key" SET "workspace_id" = 'default' WHERE "workspace_id" IS NULL;
--> statement-breakpoint
ALTER TABLE "api_key" ALTER COLUMN "workspace_id" SET DEFAULT 'default';
--> statement-breakpoint
ALTER TABLE "api_key" ALTER COLUMN "workspace_id" SET NOT NULL;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'api_key_workspace_id_workspace_id_fk'
  ) THEN
    ALTER TABLE "api_key"
      ADD CONSTRAINT "api_key_workspace_id_workspace_id_fk"
      FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT;
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "apiKey_workspaceId_idx" ON "api_key" ("workspace_id");
--> statement-breakpoint

ALTER TABLE "solution" ADD COLUMN IF NOT EXISTS "workspace_id" text;
--> statement-breakpoint
ALTER TABLE "solution" ADD COLUMN IF NOT EXISTS "scope" text;
--> statement-breakpoint
ALTER TABLE "solution" ADD COLUMN IF NOT EXISTS "repository_id" text;
--> statement-breakpoint
ALTER TABLE "solution" ADD COLUMN IF NOT EXISTS "repository" text;
--> statement-breakpoint
ALTER TABLE "solution" ADD COLUMN IF NOT EXISTS "status" text;
--> statement-breakpoint
ALTER TABLE "solution" ADD COLUMN IF NOT EXISTS "incompatible" boolean;
--> statement-breakpoint
ALTER TABLE "solution" ADD COLUMN IF NOT EXISTS "installation_id" text;
--> statement-breakpoint
ALTER TABLE "solution" ADD COLUMN IF NOT EXISTS "root_cause" text;
--> statement-breakpoint
ALTER TABLE "solution" ADD COLUMN IF NOT EXISTS "verification" text;
--> statement-breakpoint
ALTER TABLE "solution" ADD COLUMN IF NOT EXISTS "fingerprints" text;
--> statement-breakpoint
ALTER TABLE "solution" ADD COLUMN IF NOT EXISTS "framework" text;
--> statement-breakpoint
ALTER TABLE "solution" ADD COLUMN IF NOT EXISTS "runtime" text;
--> statement-breakpoint
ALTER TABLE "solution" ADD COLUMN IF NOT EXISTS "package_manager" text;
--> statement-breakpoint
ALTER TABLE "solution" ADD COLUMN IF NOT EXISTS "package_name" text;
--> statement-breakpoint
ALTER TABLE "solution" ADD COLUMN IF NOT EXISTS "package_context" text;
--> statement-breakpoint
ALTER TABLE "solution" ADD COLUMN IF NOT EXISTS "dependency_context" text;
--> statement-breakpoint
ALTER TABLE "solution" ADD COLUMN IF NOT EXISTS "confidence" text;
--> statement-breakpoint
ALTER TABLE "solution" ADD COLUMN IF NOT EXISTS "episode_evidence_ids" text;
--> statement-breakpoint
UPDATE "solution"
SET
  "workspace_id" = COALESCE("workspace_id", 'default'),
  "scope" = COALESCE("scope", 'workspace'),
  "status" = 'legacy',
  "incompatible" = COALESCE("incompatible", false)
WHERE "workspace_id" IS NULL
   OR "scope" IS NULL
   OR "status" IS NULL
   OR "incompatible" IS NULL;
--> statement-breakpoint
ALTER TABLE "solution" ALTER COLUMN "workspace_id" SET DEFAULT 'default';
--> statement-breakpoint
ALTER TABLE "solution" ALTER COLUMN "workspace_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "solution" ALTER COLUMN "scope" SET DEFAULT 'workspace';
--> statement-breakpoint
ALTER TABLE "solution" ALTER COLUMN "scope" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "solution" ALTER COLUMN "status" SET DEFAULT 'legacy';
--> statement-breakpoint
ALTER TABLE "solution" ALTER COLUMN "status" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "solution" ALTER COLUMN "incompatible" SET DEFAULT false;
--> statement-breakpoint
ALTER TABLE "solution" ALTER COLUMN "incompatible" SET NOT NULL;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'solution_workspace_id_workspace_id_fk'
  ) THEN
    ALTER TABLE "solution"
      ADD CONSTRAINT "solution_workspace_id_workspace_id_fk"
      FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'solution_scope_check'
  ) THEN
    ALTER TABLE "solution"
      ADD CONSTRAINT "solution_scope_check"
      CHECK ("scope" IN ('repository', 'workspace'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'solution_status_check'
  ) THEN
    ALTER TABLE "solution"
      ADD CONSTRAINT "solution_status_check"
      CHECK ("status" IN ('provisional', 'verified', 'needs_revalidation', 'disputed', 'superseded', 'reverted', 'legacy'));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "solution_workspaceId_idx" ON "solution" ("workspace_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "solution_workspace_status_idx" ON "solution" ("workspace_id", "status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "solution_workspace_repository_idx" ON "solution" ("workspace_id", "repository_id");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "solution_revision" (
	"id" text PRIMARY KEY NOT NULL,
	"solution_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"revision" integer NOT NULL,
	"problem" text NOT NULL,
	"root_cause" text,
	"solution" text NOT NULL,
	"verification" text,
	"fingerprints" text,
	"framework" text,
	"runtime" text,
	"package_manager" text,
	"package_name" text,
	"package_context" text,
	"dependency_context" text,
	"confidence" text,
	"episode_evidence_ids" text,
	"repository_id" text,
	"scope" text DEFAULT 'workspace' NOT NULL,
	"tags" text,
	"user_id" text,
	"installation_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "solution_revision_solution_id_solution_id_fk" FOREIGN KEY ("solution_id") REFERENCES "solution"("id") ON DELETE CASCADE,
	CONSTRAINT "solution_revision_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT,
	CONSTRAINT "solution_revision_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "solution_revision_solution_revision_unique" ON "solution_revision" ("solution_id", "revision");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "solution_revision_workspace_idx" ON "solution_revision" ("workspace_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "solution_revision_solution_idx" ON "solution_revision" ("solution_id");
--> statement-breakpoint
INSERT INTO "solution_revision" (
  "id", "solution_id", "workspace_id", "revision", "problem", "root_cause", "solution", "verification",
  "fingerprints", "framework", "runtime", "package_manager", "package_name", "package_context",
  "dependency_context", "confidence", "episode_evidence_ids", "repository_id", "scope", "tags",
  "user_id", "installation_id", "created_at"
)
SELECT
  'legacy-' || s."id", s."id", s."workspace_id", 1, s."problem", s."root_cause", s."solution", s."verification",
  s."fingerprints", s."framework", s."runtime", s."package_manager", s."package_name", s."package_context",
  s."dependency_context", s."confidence", s."episode_evidence_ids", s."repository_id", s."scope", s."tags",
  s."user_id", s."installation_id", s."created_at"
FROM "solution" s
WHERE NOT EXISTS (
  SELECT 1 FROM "solution_revision" r WHERE r."solution_id" = s."id"
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "solution_use" (
	"id" text PRIMARY KEY NOT NULL,
	"solution_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"installation_id" text NOT NULL,
	"outcome" text NOT NULL,
	"verification_level" text DEFAULT 'medium' NOT NULL,
	"episode_id" text,
	"applied_summary" text,
	"verification_evidence" text,
	"user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "solution_use_solution_id_solution_id_fk" FOREIGN KEY ("solution_id") REFERENCES "solution"("id") ON DELETE CASCADE,
	CONSTRAINT "solution_use_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT,
	CONSTRAINT "solution_use_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL,
	CONSTRAINT "solution_use_outcome_check" CHECK ("outcome" IN ('decisive', 'partial', 'ineffective')),
	CONSTRAINT "solution_use_verification_level_check" CHECK ("verification_level" IN ('high', 'medium'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "solution_use_solution_idx" ON "solution_use" ("solution_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "solution_use_workspace_idx" ON "solution_use" ("workspace_id");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "solution_conflict" (
	"id" text PRIMARY KEY NOT NULL,
	"solution_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"installation_id" text NOT NULL,
	"episode_id" text,
	"reason" text,
	"evidence" text,
	"incompatible" boolean DEFAULT true NOT NULL,
	"user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "solution_conflict_solution_id_solution_id_fk" FOREIGN KEY ("solution_id") REFERENCES "solution"("id") ON DELETE CASCADE,
	CONSTRAINT "solution_conflict_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT,
	CONSTRAINT "solution_conflict_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "solution_conflict_solution_idx" ON "solution_conflict" ("solution_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "solution_conflict_workspace_idx" ON "solution_conflict" ("workspace_id");
