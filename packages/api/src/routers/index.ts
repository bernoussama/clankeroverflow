import { protectedProcedure, publicProcedure, router } from "../index";
import { solutionsRouter } from "./solutions";
import { knowledgeRouter } from "./knowledge";
import { createWorkspaceKey, workspaceRouter } from "./workspace";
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

      // Bound server-side to a workspace the authorizing user is a member of.
      const {
        workspaceId: _workspaceId,
        createdAt: _createdAt,
        ...created
      } = await createWorkspaceKey(ctx, {
        userId: session.user.id,
        name: input.clientName?.trim() || "CLI setup",
      });
      return created;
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
  workspace: workspaceRouter,
});
export type AppRouter = typeof appRouter;
