import { and, desc, eq } from "drizzle-orm";

import { schema, type Database } from "@clankeroverflow/db";

/**
 * The workspace a signed-in user works in: the one they joined last, so
 * accepting a team invitation is all it takes for the next key they create to
 * share the team's memory. Someone without any gets a personal one. Its id is
 * derived from the user, so concurrent first requests create a single row.
 */
export async function resolveUserWorkspaceId(db: Database, userId: string): Promise<string> {
  const [membership] = await db
    .select({ id: schema.workspaceMember.workspaceId })
    .from(schema.workspaceMember)
    .where(eq(schema.workspaceMember.userId, userId))
    .orderBy(desc(schema.workspaceMember.createdAt), desc(schema.workspaceMember.workspaceId))
    .limit(1);
  if (membership) return membership.id;
  const id = `personal-${userId}`;
  await db.transaction(async (tx) => {
    await tx
      .insert(schema.workspace)
      .values({ id, slug: id, name: "Personal" })
      .onConflictDoNothing();
    await tx
      .insert(schema.workspaceMember)
      .values({ workspaceId: id, userId, role: "owner" })
      .onConflictDoNothing();
  });
  return id;
}

/** The user's role in a workspace; undefined when they are not a member. */
export async function workspaceRole(
  db: Pick<Database, "select">,
  workspaceId: string,
  userId: string,
) {
  const [membership] = await db
    .select({ role: schema.workspaceMember.role })
    .from(schema.workspaceMember)
    .where(
      and(
        eq(schema.workspaceMember.workspaceId, workspaceId),
        eq(schema.workspaceMember.userId, userId),
      ),
    )
    .limit(1);
  return membership?.role;
}

/**
 * Bind an installation credential to a workspace server-side. Callers check
 * membership first; afterwards a credential's workspace never changes.
 */
export async function bindApiKeyToWorkspace(db: Database, apiKeyId: string, workspaceId: string) {
  await db.update(schema.apikey).set({ workspaceId }).where(eq(schema.apikey.id, apiKeyId));
}

/**
 * The workspace a verified API key may use: the one it is bound to, while its
 * owner is still a member. Better Auth returns only the columns in its own
 * schema, so the binding has to be read from the table.
 */
export async function resolveApiKeyWorkspaceId(
  db: Database,
  apiKeyId: string,
): Promise<string | undefined> {
  const [key] = await db
    .select({ workspaceId: schema.apikey.workspaceId })
    .from(schema.apikey)
    .innerJoin(
      schema.workspaceMember,
      and(
        eq(schema.workspaceMember.workspaceId, schema.apikey.workspaceId),
        eq(schema.workspaceMember.userId, schema.apikey.referenceId),
      ),
    )
    .where(eq(schema.apikey.id, apiKeyId))
    .limit(1);
  return key?.workspaceId;
}
