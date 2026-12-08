import { protectedProcedure, publicProcedure, router } from "../index";
import { bindApiKeyToWorkspace, resolveUserWorkspaceId } from "../workspace";
import { solutionsRouter } from "./solutions";
import { knowledgeRouter } from "./knowledge";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

const cliAuthRouter = router({
  exchangeDeviceToken: publicProcedure
    .input(
      z.object({
        accessToken: z.string().min(1),
        clientName: z.string().trim().min(1).max(100).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const session = await ctx.auth.api.getSession({
        headers: {
          authorization: `Bearer ${input.accessToken}`,
        },
      });

      if (!session?.user?.id) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Invalid or expired device authorization token",
        });
      }

      // Installation credentials are bound to a workspace server-side, from
      // the authorizing user's own workspace. Client input cannot influence
      // the binding, and an installation without a workspace must fail now
      // rather than silently join a well-known workspace later.
      const workspaceId = await resolveUserWorkspaceId(ctx.db, session.user.id);
      if (!workspaceId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "No workspace available for this installation",
        });
      }

      const name = input.clientName?.trim() || "CLI setup";
      const created = await ctx.auth.api.createApiKey({
        body: {
          name,
          userId: session.user.id,
        },
      });
      await bindApiKeyToWorkspace(ctx.db, created.id, workspaceId);

      return {
        key: created.key,
        id: created.id,
        name: created.name,
        start: created.start,
        prefix: created.prefix,
      };
    }),
});

export const appRouter = router({
  healthCheck: publicProcedure.query(() => {
    return "OK";
  }),
  apiKeyCheck: publicProcedure.query(({ ctx }) => {
    return Boolean(ctx.apiKey);
  }),
  privateData: protectedProcedure.query(({ ctx }) => {
    return {
      message: "This is private",
      user: ctx.session.user,
    };
  }),
  cliAuth: cliAuthRouter,
  solutions: solutionsRouter,
  knowledge: knowledgeRouter,
});
export type AppRouter = typeof appRouter;
