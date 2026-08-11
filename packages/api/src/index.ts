import { initTRPC, TRPCError } from "@trpc/server";

import type { Context } from "./context";

export const t = initTRPC.context<Context>().create();

export const router = t.router;

export const publicProcedure = t.procedure;

export const protectedProcedure = t.procedure.use(({ ctx, next }) => {
  if (!ctx.session) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "Authentication required",
      cause: "No session",
    });
  }
  return next({
    ctx: {
      ...ctx,
      session: ctx.session,
    },
  });
});

/** Hosted solution APIs require either a web session or a verified API key. */
export const workspaceProcedure = t.procedure.use(({ ctx, next }) => {
  if (!ctx.session && !ctx.apiKey) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "Authentication required",
      cause: "No session or API key",
    });
  }

  return next({
    ctx: {
      ...ctx,
      workspaceId: ctx.workspaceId ?? "default",
    },
  });
});

/** Agent writes and evidence must carry an API-key installation identity. */
export const agentProcedure = workspaceProcedure.use(({ ctx, next }) => {
  if (!ctx.apiKey || !ctx.installationId) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "A verified API key is required for agent operations",
      cause: "No installation identity",
    });
  }

  return next({
    ctx: {
      ...ctx,
      apiKey: ctx.apiKey,
      installationId: ctx.installationId,
    },
  });
});
