-- Membership decides who may use a workspace. Until now every user of a
-- deployment shared its first workspace.
CREATE TABLE "workspace_member" (
  "workspace_id" text NOT NULL REFERENCES "workspace"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "role" text DEFAULT 'member' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "workspace_member_workspace_id_user_id_pk" PRIMARY KEY ("workspace_id", "user_id"),
  CONSTRAINT "workspace_member_role_check" CHECK ("role" in ('owner', 'member'))
);
--> statement-breakpoint
CREATE INDEX "workspace_member_user_idx" ON "workspace_member" ("user_id");
--> statement-breakpoint
CREATE TABLE "workspace_invite" (
  "code_hash" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspace"("id") ON DELETE CASCADE,
  "created_by" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "workspace_invite_workspace_idx" ON "workspace_invite" ("workspace_id");
--> statement-breakpoint
-- Keep exactly the access people have today: everyone is a member of the
-- primary workspace (what web sessions resolved to) and of every workspace
-- one of their keys is bound to. Later sign-ups get a workspace of their own.
INSERT INTO "workspace_member" ("workspace_id", "user_id")
  SELECT w."id", u."id"
  FROM (SELECT "id" FROM "workspace" ORDER BY "created_at", "id" LIMIT 1) w
  CROSS JOIN "user" u
  UNION
  SELECT "workspace_id", "user_id" FROM "api_key";
--> statement-breakpoint
-- Someone has to be able to invite and remove: the longest-standing member.
UPDATE "workspace_member" m SET "role" = 'owner'
  FROM (
    SELECT DISTINCT ON (wm."workspace_id") wm."workspace_id", wm."user_id"
    FROM "workspace_member" wm JOIN "user" u ON u."id" = wm."user_id"
    ORDER BY wm."workspace_id", u."created_at", u."id"
  ) first
  WHERE m."workspace_id" = first."workspace_id" AND m."user_id" = first."user_id";
