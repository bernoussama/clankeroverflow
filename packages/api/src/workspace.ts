import { asc, eq } from "drizzle-orm";

import { schema, type Database } from "@clankeroverflow/db";

/**
 * Resolve the workspace a user belongs to.
 *
 * Workspace membership is not modeled yet: every user of a deployment shares
 * its primary workspace. Replace the lookup with a membership query when
 * per-user workspaces arrive; callers must treat "no workspace" as "no
 * access", never as a fallback to a well-known workspace.
 */
export async function resolveUserWorkspaceId(
  db: Database,
  _userId: string,
): Promise<string | undefined> {
  const rows = await db
    .select({ id: schema.workspace.id })
    .from(schema.workspace)
    .orderBy(asc(schema.workspace.createdAt), asc(schema.workspace.id))
    .limit(1);
  return rows[0]?.id;
}

/**
 * Bind an installation credential to a workspace server-side.
 *
 * The binding is written by the server right after key creation and is never
 * taken from client input, so a credential's authority is fixed at
 * installation time.
 */
export async function bindApiKeyToWorkspace(db: Database, apiKeyId: string, workspaceId: string) {
  await db.update(schema.apikey).set({ workspaceId }).where(eq(schema.apikey.id, apiKeyId));
}

/**
 * The workspace a verified API key is bound to. Better Auth returns only the
 * columns in its own schema, so the verified key never carries `workspaceId`
 * and the binding has to be read from the table.
 */
export async function resolveApiKeyWorkspaceId(
  db: Database,
  apiKeyId: string,
): Promise<string | undefined> {
  const rows = await db
    .select({ workspaceId: schema.apikey.workspaceId })
    .from(schema.apikey)
    .where(eq(schema.apikey.id, apiKeyId))
    .limit(1);
  return rows[0]?.workspaceId;
}
