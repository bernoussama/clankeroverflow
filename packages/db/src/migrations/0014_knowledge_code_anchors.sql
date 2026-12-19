-- Code anchors: the files a note (usually a fix) depends on, as
-- [{ "repo", "path", "sha256" }] with a repository identity and repo-relative
-- paths. Synced so any machine or teammate with the repository can tell when
-- the code a fix was written for has changed.
ALTER TABLE "knowledge" ADD COLUMN IF NOT EXISTS "code_anchors" jsonb DEFAULT '[]'::jsonb NOT NULL;
