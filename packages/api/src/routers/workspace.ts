import { createHash, randomBytes, randomUUID } from "node:crypto";

import { TRPCError } from "@trpc/server";
import { and, asc, count, desc, eq, gt } from "drizzle-orm";
import { z } from "zod";

import { schema, type Database } from "@clankeroverflow/db";

import type { Context } from "../context";
import { protectedProcedure, router } from "../index";
import { bindApiKeyToWorkspace, resolveUserWorkspaceId, workspaceRole } from "../workspace";

/**
 * Who shares a memory. Every procedure needs a signed-in person: an agent's
 * API key can read and write notes, but must not be able to let others in.
 */

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const workspaceIdSchema = z.string().trim().min(1).max(200);

const hashInvite = (code: string) => createHash("sha256").update(code).digest("hex");

async function requireRole(
  db: Pick<Database, "select">,
  workspaceId: string,
  userId: string,
  needed: "member" | "owner",
) {
  const role = await workspaceRole(db, workspaceId, userId);
  // The same answer for a workspace that does not exist and one you are not in.
  if (!role) throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found" });
  if (needed === "owner" && role !== "owner")
    throw new TRPCError({ code: "FORBIDDEN", message: "Only a workspace owner can do this" });
}

/** Create an API key for `userId`, bound to a workspace they are a member of. */
export async function createWorkspaceKey(
  ctx: Pick<Context, "auth" | "db">,
  input: { userId: string; name: string; workspaceId?: string },
) {
  if (input.workspaceId) await requireRole(ctx.db, input.workspaceId, input.userId, "member");
  const workspaceId = input.workspaceId ?? (await resolveUserWorkspaceId(ctx.db, input.userId));
  const created = await ctx.auth.api.createApiKey({
    body: { name: input.name, userId: input.userId },
  });
  await bindApiKeyToWorkspace(ctx.db, created.id, workspaceId);
  return {
    key: created.key,
    id: created.id,
    name: created.name,
    start: created.start,
    prefix: created.prefix,
    createdAt: created.createdAt,
    workspaceId,
  };
}

export const workspaceRouter = router({
  /** The caller's workspaces, the one new keys use by default first. */
  list: protectedProcedure.query(({ ctx }) =>
    ctx.db
      .select({
        id: schema.workspace.id,
        name: schema.workspace.name,
        role: schema.workspaceMember.role,
      })
      .from(schema.workspaceMember)
      .innerJoin(schema.workspace, eq(schema.workspace.id, schema.workspaceMember.workspaceId))
      .where(eq(schema.workspaceMember.userId, ctx.session.user.id))
      .orderBy(desc(schema.workspaceMember.createdAt), desc(schema.workspaceMember.workspaceId)),
  ),

  create: protectedProcedure
    .input(z.object({ name: z.string().trim().min(1).max(100) }))
    .mutation(async ({ ctx, input }) => {
      const id = randomUUID();
      await ctx.db.transaction(async (tx) => {
        await tx.insert(schema.workspace).values({ id, slug: id, name: input.name });
        await tx
          .insert(schema.workspaceMember)
          .values({ workspaceId: id, userId: ctx.session.user.id, role: "owner" });
      });
      return { id, name: input.name, role: "owner" as const };
    }),

  members: protectedProcedure
    .input(z.object({ workspaceId: workspaceIdSchema }))
    .query(async ({ ctx, input }) => {
      await requireRole(ctx.db, input.workspaceId, ctx.session.user.id, "member");
      return ctx.db
        .select({
          userId: schema.user.id,
          name: schema.user.name,
          role: schema.workspaceMember.role,
        })
        .from(schema.workspaceMember)
        .innerJoin(schema.user, eq(schema.user.id, schema.workspaceMember.userId))
        .where(eq(schema.workspaceMember.workspaceId, input.workspaceId))
        .orderBy(asc(schema.workspaceMember.createdAt), asc(schema.user.id));
    }),

  /** A code that lets one person join. Shown once; only its hash is kept. */
  invite: protectedProcedure
    .input(z.object({ workspaceId: workspaceIdSchema }))
    .mutation(async ({ ctx, input }) => {
      await requireRole(ctx.db, input.workspaceId, ctx.session.user.id, "owner");
      const code = `join_${randomBytes(24).toString("base64url")}`;
      const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
      await ctx.db.insert(schema.workspaceInvite).values({
        codeHash: hashInvite(code),
        workspaceId: input.workspaceId,
        createdBy: ctx.session.user.id,
        expiresAt,
      });
      return { code, expiresAt };
    }),

  join: protectedProcedure
    .input(z.object({ code: z.string().trim().min(1).max(200) }))
    .mutation(async ({ ctx, input }) => {
      const codeHash = hashInvite(input.code);
      return ctx.db.transaction(async (tx) => {
        // Deleting is what claims the code, so two people cannot both use it.
        const [invite] = await tx
          .delete(schema.workspaceInvite)
          .where(
            and(
              eq(schema.workspaceInvite.codeHash, codeHash),
              gt(schema.workspaceInvite.expiresAt, new Date()),
            ),
          )
          .returning({ workspaceId: schema.workspaceInvite.workspaceId });
        if (!invite)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "This invitation is invalid, expired or already used",
          });
        await tx
          .insert(schema.workspaceMember)
          .values({ workspaceId: invite.workspaceId, userId: ctx.session.user.id })
          .onConflictDoNothing();
        const [workspace] = await tx
          .select({ id: schema.workspace.id, name: schema.workspace.name })
          .from(schema.workspace)
          .where(eq(schema.workspace.id, invite.workspaceId));
        return workspace!;
      });
    }),

  /** Remove someone (owners), or leave (anyone). Their keys stop working at once. */
  removeMember: protectedProcedure
    .input(z.object({ workspaceId: workspaceIdSchema, userId: z.string().min(1).max(200) }))
    .mutation(async ({ ctx, input }) => {
      const self = input.userId === ctx.session.user.id;
      await ctx.db.transaction(async (tx) => {
        await requireRole(tx, input.workspaceId, ctx.session.user.id, self ? "member" : "owner");
        // Two owners leaving at once must not leave the workspace without one.
        await tx
          .select({ id: schema.workspace.id })
          .from(schema.workspace)
          .where(eq(schema.workspace.id, input.workspaceId))
          .for("update");
        const [removed] = await tx
          .delete(schema.workspaceMember)
          .where(
            and(
              eq(schema.workspaceMember.workspaceId, input.workspaceId),
              eq(schema.workspaceMember.userId, input.userId),
            ),
          )
          .returning({ role: schema.workspaceMember.role });
        if (!removed) throw new TRPCError({ code: "NOT_FOUND", message: "Member not found" });
        // Codes they handed out would let them, or anyone, back in.
        await tx
          .delete(schema.workspaceInvite)
          .where(
            and(
              eq(schema.workspaceInvite.workspaceId, input.workspaceId),
              eq(schema.workspaceInvite.createdBy, input.userId),
            ),
          );
        const [owners] = await tx
          .select({ n: count() })
          .from(schema.workspaceMember)
          .where(
            and(
              eq(schema.workspaceMember.workspaceId, input.workspaceId),
              eq(schema.workspaceMember.role, "owner"),
            ),
          );
        if (!owners?.n)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "The last owner cannot leave the workspace",
          });
      });
      return { removed: true as const };
    }),

  createKey: protectedProcedure
    .input(
      z.object({
        name: z.string().trim().min(1).max(100),
        workspaceId: workspaceIdSchema.optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      createWorkspaceKey(ctx, { ...input, userId: ctx.session.user.id }),
    ),
});
