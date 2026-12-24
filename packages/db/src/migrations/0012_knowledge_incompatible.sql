-- Self-reported applicability (plan §3.5): an explicit incompatibility
-- blocks reuse without quarantining the entry the way a conflict does.
-- Unknown compatibility stays the default (candidate, never blocked).
ALTER TABLE "knowledge" ADD COLUMN IF NOT EXISTS "incompatible" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "knowledge_revision" ADD COLUMN IF NOT EXISTS "incompatible" boolean DEFAULT false NOT NULL;
