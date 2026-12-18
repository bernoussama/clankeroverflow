import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, lt, or, sql } from "drizzle-orm";
import { z } from "zod";

import {
  schema,
  type Database,
  type SolutionScope,
  type SolutionStatus,
  type SolutionUseOutcome,
} from "@clankeroverflow/db";
import { searchSolutions } from "@clankeroverflow/db/search";

import { addRequestLogFields } from "../context";
import { agentProcedure, router, workspaceProcedure } from "../index";
import { errorFields, logError } from "../logger";
import { assertRateLimit } from "../rate-limit";
import { DB_TIMEOUT_MS, withTimeout } from "../utils/withTimeout";

const SEARCH_RATE_LIMIT = { limit: 60, windowMs: 60 * 1000 };

const defaultVisibleStatuses: SolutionStatus[] = ["verified", "provisional"];
const legacyVisibleStatuses: SolutionStatus[] = [...defaultVisibleStatuses, "legacy"];

const solutionResponseColumns = {
  id: schema.solution.id,
  workspaceId: schema.solution.workspaceId,
  scope: schema.solution.scope,
  repositoryId: schema.solution.repositoryId,
  status: schema.solution.status,
  incompatible: schema.solution.incompatible,
  installationId: schema.solution.installationId,
  problem: schema.solution.problem,
  rootCause: schema.solution.rootCause,
  solution: schema.solution.solution,
  verification: schema.solution.verification,
  fingerprints: schema.solution.fingerprints,
  framework: schema.solution.framework,
  runtime: schema.solution.runtime,
  packageManager: schema.solution.packageManager,
  packageName: schema.solution.packageName,
  packageContext: schema.solution.packageContext,
  dependencyContext: schema.solution.dependencyContext,
  confidence: schema.solution.confidence,
  episodeEvidenceIds: schema.solution.episodeEvidenceIds,
  tags: schema.solution.tags,
  userId: schema.solution.userId,
  score: schema.solution.score,
  createdAt: schema.solution.createdAt,
};

const solutionHeaderColumns = {
  id: schema.solution.id,
  workspaceId: schema.solution.workspaceId,
  scope: schema.solution.scope,
  repositoryId: schema.solution.repositoryId,
  status: schema.solution.status,
  incompatible: schema.solution.incompatible,
  problem: schema.solution.problem,
  solution: schema.solution.solution,
  rootCause: schema.solution.rootCause,
  verification: schema.solution.verification,
  fingerprints: schema.solution.fingerprints,
  framework: schema.solution.framework,
  runtime: schema.solution.runtime,
  packageManager: schema.solution.packageManager,
  packageName: schema.solution.packageName,
  packageContext: schema.solution.packageContext,
  confidence: schema.solution.confidence,
  tags: schema.solution.tags,
  score: schema.solution.score,
  createdAt: schema.solution.createdAt,
};

const SENSITIVE_CONTENT_PATTERNS = [
  /-----BEGIN(?: [^-]+)? PRIVATE KEY-----/i,
  /\b(?:authorization|x-clanker-api-key|x-api-key|api[_-]?key|secret|token|password)\s*[:=]\s*\S+/i,
  /\b(?:DATABASE_URL|BETTER_AUTH_SECRET|CLANKER_API_KEY|AWS_SECRET_ACCESS_KEY)\s*=\s*\S+/i,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/i,
];

const ABSOLUTE_PATH_PATTERN =
  /(?:^|[\s("'`])(?:~\/|\/(?!\/)(?:[^\s"'`)]+\/)+[^\s"'`)]*|[A-Za-z]:[\\/]|\\\\)/u;
const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const PHONE_PATTERN = /(?:^|\D)(?:\+?\d[\d .()-]{7,}\d)(?:\D|$)/u;
const CUSTOMER_PATTERN =
  /\b(?:customer|client|patient|tenant)\s*(?:id|email|phone|name|data)\s*[:=]/i;
const URL_PATTERN = /https?:\/\/[^\s)\]>]+/giu;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u;

type StructuredSolutionInput = {
  problem: string;
  rootCause?: string;
  root_cause?: string;
  solution?: string;
  fix?: string;
  verification?: string;
  fingerprints?: string | string[];
  tags?: string | string[];
  framework?: string;
  runtime?: string;
  packageManager?: string;
  package?: string;
  dependencyContext?: string;
  confidence?: "high" | "medium";
  episodeEvidenceIds?: string[];
  evidence?: EvidenceInput;
  scope?: SolutionScope;
  repositoryId?: string;
  repository_id?: string;
  repository?: string;
  packageContext?: string;
  dependency?: string;
  dependencies?: string | string[];
  status?: "provisional" | "legacy_unverified";
  visibility?: "local_only" | "workspace";
};

type EvidenceInput = {
  episodeEvidenceIds?: string[];
  episode_evidence_ids?: string[];
  ids?: string[];
  verification?: string;
  summary?: string;
};

const textInput = (max: number) => z.string().trim().min(1).max(max);
const optionalTextInput = (max: number) => z.string().trim().max(max).optional();
const repositoryInput = z.string().trim().min(1).max(200);
const tagsInput = z.union([
  z.string().trim().max(250),
  z.array(z.string().trim().min(1).max(80)).max(30),
]);

const structuredSolutionSchema = z.object({
  problem: textInput(500),
  rootCause: optionalTextInput(12_000),
  root_cause: optionalTextInput(12_000),
  solution: optionalTextInput(30_000),
  fix: optionalTextInput(30_000),
  verification: optionalTextInput(12_000),
  fingerprints: z.union([optionalTextInput(2_000), z.array(textInput(200)).max(30)]).optional(),
  tags: tagsInput.optional(),
  framework: optionalTextInput(200),
  runtime: optionalTextInput(200),
  packageManager: optionalTextInput(200),
  package: optionalTextInput(200),
  dependencyContext: optionalTextInput(2_000),
  confidence: z.enum(["high", "medium"]).default("medium"),
  episodeEvidenceIds: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  evidence: z
    .object({
      episodeEvidenceIds: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
      episode_evidence_ids: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
      ids: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
      verification: optionalTextInput(8_000),
      summary: optionalTextInput(8_000),
    })
    .optional(),
  scope: z.enum(["repository", "workspace"]).default("workspace"),
  repositoryId: repositoryInput.optional(),
  repository_id: repositoryInput.optional(),
  repository: repositoryInput.optional(),
  packageContext: optionalTextInput(2_000),
  dependency: optionalTextInput(500),
  dependencies: z.union([optionalTextInput(2_000), z.array(textInput(200)).max(30)]).optional(),
  status: z.enum(["provisional", "legacy_unverified"]).optional(),
  visibility: z.enum(["local_only", "workspace"]).optional(),
});

const simpleLogSchema = z.object({
  problem: textInput(500),
  solution: textInput(30_000),
  tags: z.string().trim().max(250).optional(),
  scope: z.enum(["repository", "workspace"]).default("workspace"),
  repositoryId: repositoryInput.optional(),
  repository: repositoryInput.optional(),
});

const recordUseSchema = z.object({
  solutionId: z.string().trim().min(1).max(200),
  episodeId: z.string().trim().min(1).max(200),
  outcome: z.enum(["decisive", "partial", "ineffective"]),
  appliedSummary: optionalTextInput(4_000),
  verificationEvidence: z.union([
    textInput(8_000),
    z.object({
      episodeEvidenceIds: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
      episode_evidence_ids: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
      ids: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
      verification: optionalTextInput(8_000),
      summary: optionalTextInput(8_000),
    }),
  ]),
  verificationLevel: z.enum(["high", "medium"]).default("medium"),
  verificationConfidence: z.enum(["high", "medium"]).optional(),
});

const reportConflictSchema = z.object({
  solutionId: z.string().trim().min(1).max(200),
  episodeId: z.string().trim().min(1).max(200).optional(),
  reason: optionalTextInput(4_000),
  conflictSummary: optionalTextInput(4_000),
  evidence: z
    .union([
      textInput(8_000),
      z.object({
        episodeEvidenceIds: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
        episode_evidence_ids: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
        ids: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
        verification: optionalTextInput(8_000),
        summary: optionalTextInput(8_000),
      }),
    ])
    .optional(),
  incompatible: z.boolean().default(true),
});

type AnalyticsEvent = {
  distinctId: string;
  event: string;
  properties?: Record<string, unknown>;
};

type AnalyticsContext = {
  posthog?: {
    capture?: (event: AnalyticsEvent) => unknown;
    captureException?: (error: Error, distinctId?: string) => unknown;
  };
  requestLog?: Record<string, unknown>;
};

function captureAnalytics(ctx: AnalyticsContext, event: AnalyticsEvent) {
  try {
    ctx.posthog?.capture?.(event);
  } catch (error) {
    const fields = errorFields(error);
    addRequestLogFields(ctx, {
      analytics_capture_failed: true,
      analytics_event: event.event,
      ...fields,
    });
    if (!ctx.requestLog) {
      logError({ event: "posthog_capture_failed", analytics_event: event.event, ...fields });
    }
  }
}

function getAuthenticatedUserId(ctx: {
  session: { user: { id: string } } | null;
  apiKey: { referenceId: string } | null;
}) {
  return ctx.session?.user.id ?? ctx.apiKey?.referenceId ?? null;
}

function getRateLimitIdentity(ctx: {
  session: { user: { id: string } } | null;
  apiKey: { id?: string; referenceId: string } | null;
  requestIdentity?: string;
}) {
  if (ctx.apiKey?.id) return `api-key:${ctx.apiKey.id}`;
  if (ctx.session?.user.id) return `user:${ctx.session.user.id}`;
  return ctx.requestIdentity ?? "ip:unknown";
}

function getUserType(ctx: {
  session: { user: { id: string } } | null;
  apiKey: { referenceId: string } | null;
}) {
  return ctx.session ? "session" : ctx.apiKey ? "api_key" : "anonymous";
}

function assertSafeContent(values: Record<string, string | null | undefined>) {
  const text = Object.values(values)
    .filter((value): value is string => Boolean(value))
    .join("\n");

  if (CONTROL_CHARACTER_PATTERN.test(text)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Content contains control characters" });
  }

  if (SENSITIVE_CONTENT_PATTERNS.some((pattern) => pattern.test(text))) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Do not publish secrets, private keys, credentials, or authorization headers",
    });
  }

  if (ABSOLUTE_PATH_PATTERN.test(text)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Solutions must not contain absolute filesystem paths",
    });
  }

  if (EMAIL_PATTERN.test(text) || PHONE_PATTERN.test(text) || CUSTOMER_PATTERN.test(text)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Solutions must not contain personal or customer data",
    });
  }

  for (const rawUrl of text.match(URL_PATTERN) ?? []) {
    try {
      const host = new URL(rawUrl).hostname.toLowerCase();
      if (
        host.includes("prod") ||
        host.includes("production") ||
        host.startsWith("api.") ||
        (!host.endsWith("example.com") && !host.endsWith("example.test") && host !== "localhost")
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Production and private service endpoints are not allowed",
        });
      }
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid or unsafe URL" });
    }
  }
}

function assertReusableSolution(input: StructuredSolutionInput & { solution: string }) {
  assertSafeContent({
    problem: input.problem,
    rootCause: input.rootCause ?? input.root_cause,
    solution: input.solution,
    fix: input.fix,
    verification: input.verification,
    fingerprints: Array.isArray(input.fingerprints)
      ? input.fingerprints.join(", ")
      : input.fingerprints,
    tags: Array.isArray(input.tags) ? input.tags.join(", ") : input.tags,
    framework: input.framework,
    runtime: input.runtime,
    packageManager: input.packageManager,
    package: input.package,
    dependencyContext: input.dependencyContext,
    packageContext: input.packageContext,
    dependency: input.dependency,
    dependencies: Array.isArray(input.dependencies)
      ? input.dependencies.join(", ")
      : input.dependencies,
    repositoryId: input.repositoryId ?? input.repository_id ?? input.repository,
    evidence: input.evidence
      ? [input.evidence.verification, input.evidence.summary].filter(Boolean).join("\n")
      : undefined,
  });
}

function normalizeList(value: string | string[] | undefined) {
  if (!value) return null;
  return Array.isArray(value) ? value.join(", ") : value;
}

function normalizeJson(value: string[] | undefined) {
  return value?.length ? JSON.stringify(value) : null;
}

function parseStoredList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value !== "string" || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string");
    }
  } catch {
    // Older rows stored tags/fingerprints as comma-separated text.
  }
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function serializeEvidence(value: string | EvidenceInput) {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function evidenceHasSignal(value: string | EvidenceInput) {
  if (typeof value === "string") return value.trim().length > 0;
  return Boolean(
    value.verification?.trim() ||
    value.summary?.trim() ||
    value.episodeEvidenceIds?.length ||
    value.episode_evidence_ids?.length ||
    value.ids?.length,
  );
}

function buildReuseRecommendation(input: {
  status: SolutionStatus | undefined;
  incompatible?: boolean;
  outcome: SolutionUseOutcome;
  episodeId: string;
  promoted: boolean;
  needsRevalidation: boolean;
}) {
  const context = {
    status: input.status,
    incompatible: input.incompatible,
    outcome: input.outcome,
    episodeId: input.episodeId,
  };

  if (input.incompatible || ["disputed", "reverted", "superseded"].includes(input.status ?? "")) {
    return {
      decision: "avoid" as const,
      reason: "The solution is quarantined for this workspace and should not be reused.",
      context,
    };
  }

  if (
    input.needsRevalidation ||
    input.status === "needs_revalidation" ||
    input.outcome === "ineffective"
  ) {
    return {
      decision: "revalidate" as const,
      reason: "Additional verification is required before reusing this solution.",
      context,
    };
  }

  if (input.outcome === "decisive" && input.status === "verified") {
    return {
      decision: "reuse" as const,
      reason: input.promoted
        ? "The verified use promoted this solution and supports reuse in a matching context."
        : "A verified solution supplied a decisive fix in this context.",
      context,
    };
  }

  return {
    decision: "revalidate" as const,
    reason: "The recorded use was not sufficient to establish safe reuse in another context.",
    context,
  };
}

function normalizeSolutionResponse<T extends Record<string, unknown>>(
  value: T,
): T & {
  fix: unknown;
  fingerprints: string[];
  episodeEvidenceIds: string[];
  confidence: unknown;
  packageContext: unknown;
} {
  return {
    ...value,
    fix: value.solution,
    fingerprints: parseStoredList(value.fingerprints),
    episodeEvidenceIds: parseStoredList(value.episodeEvidenceIds),
    confidence: value.confidence ?? "medium",
    packageContext: value.packageContext ?? value.dependencyContext ?? null,
  };
}

function resolveRepositoryId(input: {
  repositoryId?: string;
  repository_id?: string;
  repository?: string;
}) {
  return input.repositoryId ?? input.repository_id ?? input.repository ?? null;
}

function resolveScope(input: {
  scope?: SolutionScope;
  repositoryId?: string;
  repository_id?: string;
  repository?: string;
}) {
  const repositoryId = resolveRepositoryId(input);
  const scope = input.scope ?? (repositoryId ? "repository" : "workspace");
  if (scope === "repository" && !repositoryId) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Repository-scoped solutions require repositoryId",
    });
  }
  return { scope, repositoryId };
}

function formatStructuredSolution(input: StructuredSolutionInput & { solution: string }) {
  const body = input.solution ?? input.fix ?? "";
  const sections = [
    input.rootCause || input.root_cause
      ? `## Root Cause\n${input.rootCause ?? input.root_cause}`
      : "",
    `## Verified Fix\n${body}`,
    input.verification || input.evidence?.verification
      ? `## Verification\n${input.verification ?? input.evidence?.verification}`
      : "",
    input.framework ||
    input.runtime ||
    input.packageManager ||
    input.package ||
    input.packageContext ||
    input.dependencyContext ||
    input.dependency ||
    input.dependencies
      ? [
          "## Reusable Context",
          input.framework ? `- Framework: ${input.framework}` : "",
          input.runtime ? `- Runtime: ${input.runtime}` : "",
          input.packageManager ? `- Package manager: ${input.packageManager}` : "",
          input.package ? `- Package: ${input.package}` : "",
          input.packageContext ? `- Package context: ${input.packageContext}` : "",
          input.dependencyContext ? `- Dependency context: ${input.dependencyContext}` : "",
          input.dependency ? `- Dependency: ${input.dependency}` : "",
          input.dependencies ? `- Dependencies: ${normalizeList(input.dependencies)}` : "",
        ]
          .filter(Boolean)
          .join("\n")
      : "",
  ].filter(Boolean);
  return sections.join("\n\n");
}

function solutionVisibilityWhere(
  workspaceId: string,
  solutionId: string,
  repositoryId?: string | null,
  includeLegacy = false,
) {
  const scope = repositoryId
    ? or(
        eq(schema.solution.scope, "workspace"),
        and(
          eq(schema.solution.scope, "repository"),
          eq(schema.solution.repositoryId, repositoryId),
        ),
      )
    : eq(schema.solution.scope, "workspace");
  return and(
    eq(schema.solution.id, solutionId),
    eq(schema.solution.workspaceId, workspaceId),
    scope,
    inArray(schema.solution.status, includeLegacy ? legacyVisibleStatuses : defaultVisibleStatuses),
    eq(schema.solution.incompatible, false),
  );
}

async function getVoteCounts(db: Database, solutionId: string, userId: string | null) {
  const [counts] = await db
    .select({
      upvotes: sql<number>`count(*) filter (where ${schema.solutionVote.isUpvote} = true)`.mapWith(
        Number,
      ),
      downvotes:
        sql<number>`count(*) filter (where ${schema.solutionVote.isUpvote} = false)`.mapWith(
          Number,
        ),
    })
    .from(schema.solutionVote)
    .where(eq(schema.solutionVote.solutionId, solutionId));

  let userVote: boolean | null = null;
  if (userId) {
    const [existing] = await db
      .select({ isUpvote: schema.solutionVote.isUpvote })
      .from(schema.solutionVote)
      .where(
        and(eq(schema.solutionVote.userId, userId), eq(schema.solutionVote.solutionId, solutionId)),
      )
      .limit(1);
    userVote = existing?.isUpvote ?? null;
  }

  return {
    upvotes: counts?.upvotes ?? 0,
    downvotes: counts?.downvotes ?? 0,
    userVote,
  };
}

type SolutionWrite = StructuredSolutionInput & {
  solution: string;
  workspaceId: string;
  userId: string | null;
  installationId: string | null;
  status: "provisional";
};

async function insertSolution(db: Database, input: SolutionWrite) {
  const id = crypto.randomUUID();
  const revisionId = crypto.randomUUID();
  const now = new Date();
  const { scope, repositoryId } = resolveScope(input);
  const tags = normalizeList(input.tags);
  const fingerprints = normalizeList(input.fingerprints);
  const episodeEvidenceIds = normalizeJson(input.episodeEvidenceIds);

  const values = {
    id,
    workspaceId: input.workspaceId,
    scope,
    repositoryId,
    repository: repositoryId,
    status: input.status,
    incompatible: false,
    installationId: input.installationId,
    problem: input.problem,
    rootCause: input.rootCause ?? null,
    solution: input.solution,
    verification: input.verification ?? null,
    fingerprints,
    framework: input.framework ?? null,
    runtime: input.runtime ?? null,
    packageManager: input.packageManager ?? null,
    packageName: input.package ?? null,
    packageContext: input.packageContext ?? null,
    dependencyContext: input.dependencyContext ?? null,
    confidence: input.confidence ?? null,
    episodeEvidenceIds,
    tags,
    userId: input.userId,
    score: 0,
    createdAt: now,
    updatedAt: now,
  };

  await db.insert(schema.solution).values(values);
  await db.insert(schema.solutionRevision).values({
    id: revisionId,
    solutionId: id,
    workspaceId: input.workspaceId,
    scope,
    repositoryId,
    revision: 1,
    problem: input.problem,
    rootCause: input.rootCause ?? null,
    solution: input.solution,
    verification: input.verification ?? null,
    fingerprints,
    framework: input.framework ?? null,
    runtime: input.runtime ?? null,
    packageManager: input.packageManager ?? null,
    packageName: input.package ?? null,
    packageContext: input.packageContext ?? null,
    dependencyContext: input.dependencyContext ?? null,
    confidence: input.confidence ?? null,
    episodeEvidenceIds,
    tags,
    userId: input.userId,
    installationId: input.installationId,
    createdAt: now,
  });

  return {
    id,
    revisionId,
    status: input.status,
    workspaceId: input.workspaceId,
    scope,
    repositoryId,
  };
}

function toWriteInput(
  input: StructuredSolutionInput,
  ctx: {
    workspaceId: string;
    installationId: string | null;
    session: { user: { id: string } } | null;
    apiKey: { referenceId: string } | null;
  },
) {
  const body = input.solution ?? input.fix;
  if (!body) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "A verified fix is required" });
  }
  const evidenceIds = [
    ...(input.episodeEvidenceIds ?? []),
    ...(input.evidence?.episodeEvidenceIds ?? []),
    ...(input.evidence?.episode_evidence_ids ?? []),
    ...(input.evidence?.ids ?? []),
  ];
  const normalized = {
    ...input,
    rootCause: input.rootCause ?? input.root_cause,
    verification: input.verification ?? input.evidence?.verification,
    packageContext: input.packageContext,
    dependencyContext:
      input.dependencyContext ??
      input.packageContext ??
      input.dependency ??
      normalizeList(input.dependencies) ??
      undefined,
    repositoryId: input.repositoryId ?? input.repository_id ?? input.repository,
    episodeEvidenceIds: [...new Set(evidenceIds)],
    confidence: input.confidence ?? "medium",
    solution: formatStructuredSolution({ ...input, solution: body }),
  };
  if (!normalized.rootCause || !normalized.verification) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Structured publication requires rootCause and verification",
    });
  }
  assertReusableSolution(normalized);
  resolveScope(normalized);
  return {
    ...normalized,
    workspaceId: ctx.workspaceId,
    userId: getAuthenticatedUserId(ctx),
    installationId: ctx.installationId,
    status: "provisional" as const,
  };
}

export const solutionsRouter = router({
  /** Compatibility endpoint. Team writes are still provisional and append a revision. */
  log: workspaceProcedure.input(simpleLogSchema).mutation(() => {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "log_solution is local-only; use solutions.learn to publish a provisional entry",
    });
  }),

  learn: agentProcedure.input(structuredSolutionSchema).mutation(async ({ ctx, input }) => {
    const writeInput = toWriteInput(input, ctx);
    const result = await withTimeout(
      insertSolution(ctx.db, writeInput),
      DB_TIMEOUT_MS,
      "Solution insert timed out",
    );
    addRequestLogFields(ctx, { trpc_procedure: "solutions.learn", solution_id: result.id });
    return result;
  }),

  publishProvisional: agentProcedure
    .input(structuredSolutionSchema)
    .mutation(async ({ ctx, input }) => {
      const writeInput = toWriteInput(input, ctx);
      const result = await withTimeout(
        insertSolution(ctx.db, writeInput),
        DB_TIMEOUT_MS,
        "Solution insert timed out",
      );
      addRequestLogFields(ctx, {
        trpc_procedure: "solutions.publishProvisional",
        solution_id: result.id,
      });
      return result;
    }),

  // A short alias used by newer clients.
  publish: agentProcedure.input(structuredSolutionSchema).mutation(async ({ ctx, input }) => {
    const writeInput = toWriteInput(input, ctx);
    return withTimeout(
      insertSolution(ctx.db, writeInput),
      DB_TIMEOUT_MS,
      "Solution insert timed out",
    );
  }),

  recordUse: agentProcedure.input(recordUseSchema).mutation(async ({ ctx, input }) => {
    const verificationEvidence = serializeEvidence(input.verificationEvidence);
    assertSafeContent({ appliedSummary: input.appliedSummary, verificationEvidence });
    const verificationLevel = input.verificationConfidence ?? input.verificationLevel;
    const [solutionRecord] = await withTimeout(
      ctx.db
        .select({
          id: schema.solution.id,
          status: schema.solution.status,
          incompatible: schema.solution.incompatible,
          installationId: schema.solution.installationId,
          workspaceId: schema.solution.workspaceId,
        })
        .from(schema.solution)
        .where(
          and(
            eq(schema.solution.id, input.solutionId),
            eq(schema.solution.workspaceId, ctx.workspaceId),
          ),
        )
        .limit(1),
      DB_TIMEOUT_MS,
      "Solution lookup timed out",
    );
    if (!solutionRecord) throw new TRPCError({ code: "NOT_FOUND", message: "Solution not found" });

    const useId = crypto.randomUUID();
    await withTimeout(
      ctx.db.insert(schema.solutionUse).values({
        id: useId,
        solutionId: input.solutionId,
        workspaceId: ctx.workspaceId,
        installationId: ctx.installationId,
        outcome: input.outcome as SolutionUseOutcome,
        verificationLevel,
        episodeId: input.episodeId ?? null,
        appliedSummary: input.appliedSummary ?? null,
        verificationEvidence,
        userId: getAuthenticatedUserId(ctx),
        createdAt: new Date(),
      }),
      DB_TIMEOUT_MS,
      "Solution use insert timed out",
    );

    const uses = await ctx.db
      .select({
        installationId: schema.solutionUse.installationId,
        outcome: schema.solutionUse.outcome,
      })
      .from(schema.solutionUse)
      .where(
        and(
          eq(schema.solutionUse.solutionId, input.solutionId),
          eq(schema.solutionUse.workspaceId, ctx.workspaceId),
        ),
      );
    const ineffectiveInstallations = new Set(
      uses.filter((use) => use.outcome === "ineffective").map((use) => use.installationId),
    );
    let nextStatus = solutionRecord?.status as SolutionStatus | undefined;
    let promoted = false;
    let needsRevalidation = false;

    if (
      solutionRecord?.status === "provisional" &&
      input.outcome === "decisive" &&
      solutionRecord.installationId !== ctx.installationId &&
      evidenceHasSignal(input.verificationEvidence) &&
      Boolean(input.episodeId) &&
      ["high", "medium"].includes(verificationLevel)
    ) {
      nextStatus = "verified";
      promoted = true;
    } else if (
      ineffectiveInstallations.size >= 2 &&
      !["reverted", "disputed"].includes(nextStatus ?? "")
    ) {
      nextStatus = "needs_revalidation";
      needsRevalidation = true;
    }

    if (nextStatus && nextStatus !== solutionRecord?.status) {
      await ctx.db
        .update(schema.solution)
        .set({ status: nextStatus, updatedAt: new Date() })
        .where(
          and(
            eq(schema.solution.id, input.solutionId),
            eq(schema.solution.workspaceId, ctx.workspaceId),
          ),
        );
    }

    addRequestLogFields(ctx, {
      trpc_procedure: "solutions.recordUse",
      solution_id: input.solutionId,
      use_outcome: input.outcome,
      promoted,
      needs_revalidation: needsRevalidation,
    });
    return {
      id: useId,
      solutionId: input.solutionId,
      status: nextStatus,
      promoted,
      needsRevalidation,
      reuseRecommendation: buildReuseRecommendation({
        status: nextStatus,
        incompatible: solutionRecord?.incompatible,
        outcome: input.outcome,
        episodeId: input.episodeId,
        promoted,
        needsRevalidation,
      }),
    };
  }),

  reportConflict: agentProcedure.input(reportConflictSchema).mutation(async ({ ctx, input }) => {
    const reason = input.reason ?? input.conflictSummary;
    const evidence = input.evidence ? serializeEvidence(input.evidence) : null;
    assertSafeContent({ reason, evidence });
    const [solutionRecord] = await ctx.db
      .select({ id: schema.solution.id })
      .from(schema.solution)
      .where(
        and(
          eq(schema.solution.id, input.solutionId),
          eq(schema.solution.workspaceId, ctx.workspaceId),
        ),
      )
      .limit(1);
    if (!solutionRecord) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Solution not found" });
    }
    const conflictId = crypto.randomUUID();
    // A conflict is an automatic quarantine transition. The request's
    // compatibility hint is retained only for input compatibility; callers
    // cannot opt a disputed solution back into active retrieval.
    const quarantined = true;
    await ctx.db.insert(schema.solutionConflict).values({
      id: conflictId,
      solutionId: input.solutionId,
      workspaceId: ctx.workspaceId,
      installationId: ctx.installationId,
      episodeId: input.episodeId ?? null,
      reason: reason ?? null,
      evidence,
      incompatible: quarantined,
      userId: getAuthenticatedUserId(ctx),
      createdAt: new Date(),
    });
    await ctx.db
      .update(schema.solution)
      .set({ status: "disputed", incompatible: quarantined, updatedAt: new Date() })
      .where(
        and(
          eq(schema.solution.id, input.solutionId),
          eq(schema.solution.workspaceId, ctx.workspaceId),
        ),
      );
    addRequestLogFields(ctx, {
      trpc_procedure: "solutions.reportConflict",
      solution_id: input.solutionId,
      conflict_id: conflictId,
      quarantined,
    });
    return {
      id: conflictId,
      solutionId: input.solutionId,
      status: "disputed" as const,
      incompatible: quarantined,
      quarantined,
    };
  }),

  dismiss: agentProcedure
    .input(
      z.object({
        solutionId: z.string().trim().min(1).max(200),
        episodeId: z.string().trim().min(1).max(200),
        reason: optionalTextInput(4_000),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertSafeContent({ reason: input.reason });
      const [solutionRecord] = await ctx.db
        .select({ id: schema.solution.id, status: schema.solution.status })
        .from(schema.solution)
        .where(
          and(
            eq(schema.solution.id, input.solutionId),
            eq(schema.solution.workspaceId, ctx.workspaceId),
          ),
        )
        .limit(1);
      if (!solutionRecord)
        throw new TRPCError({ code: "NOT_FOUND", message: "Solution not found" });
      // Dismissal closes the current episode only. The hosted schema has no
      // global dismissal state, so never mutate the team solution status here.
      addRequestLogFields(ctx, {
        trpc_procedure: "solutions.dismiss",
        solution_id: input.solutionId,
        episode_id: input.episodeId,
        dismissed: true,
      });
      return {
        solutionId: input.solutionId,
        episodeId: input.episodeId,
        status: solutionRecord.status as SolutionStatus,
        dismissed: true as const,
      };
    }),

  search: workspaceProcedure
    .input(
      z.object({
        query: z.string().min(1, "Search query is required").max(500, "Search query too long"),
        limit: z.number().min(1).max(20).default(1),
        mode: z
          .literal("keyword", {
            error: "Semantic and hybrid search were removed in v2; use keyword search.",
          })
          .default("keyword"),
        keywordStrategy: z.enum(["exact", "tiered"]).default("exact"),
        repositoryId: repositoryInput.optional(),
        repository: repositoryInput.optional(),
        includeLegacy: z.boolean().default(false),
        scope: z.enum(["repository", "workspace"]).optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const trimmed = input.query.trim();
      addRequestLogFields(ctx, {
        trpc_procedure: "solutions.search",
        search_mode: input.mode,
        query_length: trimmed.length,
        user_type: getUserType(ctx),
      });
      if (!trimmed) return [];
      const requestedRepositoryId = input.repositoryId ?? input.repository ?? null;
      if (input.scope === "repository" && !requestedRepositoryId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Repository scope requires repositoryId",
        });
      }
      const repositoryId = input.scope === "workspace" ? null : requestedRepositoryId;
      assertRateLimit({
        key: `solutions.search:${getRateLimitIdentity(ctx)}`,
        ...SEARCH_RATE_LIMIT,
      });
      const results = await withTimeout(
        searchSolutions(ctx.db, {
          query: trimmed,
          limit: input.limit,
          strategy: input.keywordStrategy,
          workspaceId: ctx.workspaceId,
          repositoryId,
          repository: repositoryId,
          includeLegacy: input.includeLegacy,
        }),
        DB_TIMEOUT_MS,
        "Solution search timed out",
      );
      captureAnalytics(ctx, {
        distinctId: getAuthenticatedUserId(ctx) ?? "authenticated",
        event: "solution searched",
        properties: {
          search_mode: input.mode,
          keyword_strategy: input.keywordStrategy,
          query_length: trimmed.length,
          result_count: results.length,
        },
      });
      addRequestLogFields(ctx, { result_count: results.length });
      return results.map((result) =>
        normalizeSolutionResponse(result as unknown as Record<string, unknown>),
      );
    }),

  getById: workspaceProcedure
    .input(
      z.object({
        id: z.string().trim().min(1).max(200),
        repositoryId: repositoryInput.optional(),
        includeLegacy: z.boolean().default(false),
      }),
    )
    .query(async ({ ctx, input }) => {
      const [result] = await withTimeout(
        ctx.db
          .select(solutionResponseColumns)
          .from(schema.solution)
          .where(
            solutionVisibilityWhere(
              ctx.workspaceId,
              input.id,
              input.repositoryId,
              input.includeLegacy,
            ),
          )
          .limit(1),
        DB_TIMEOUT_MS,
        "Solution lookup timed out",
      );
      if (!result) throw new TRPCError({ code: "NOT_FOUND", message: "Solution not found" });
      const voteCounts = await withTimeout(
        getVoteCounts(ctx.db, input.id, getAuthenticatedUserId(ctx)),
        DB_TIMEOUT_MS,
        "Vote counts lookup timed out",
      );
      captureAnalytics(ctx, {
        distinctId: getAuthenticatedUserId(ctx) ?? "authenticated",
        event: "solution viewed",
        properties: { solution_id: input.id, has_tags: Boolean(result.tags) },
      });
      return {
        ...normalizeSolutionResponse(result as unknown as Record<string, unknown>),
        ...voteCounts,
      };
    }),

  list: workspaceProcedure
    .input(
      z.object({
        limit: z.number().min(1).max(50).default(20),
        cursor: z.object({ createdAt: z.string(), id: z.string(), score: z.number() }).nullish(),
        sort: z.enum(["recent", "top"]).default("recent"),
        repositoryId: repositoryInput.optional(),
        includeLegacy: z.boolean().default(false),
      }),
    )
    .query(async ({ ctx, input }) => {
      const scope = input.repositoryId
        ? or(
            eq(schema.solution.scope, "workspace"),
            and(
              eq(schema.solution.scope, "repository"),
              eq(schema.solution.repositoryId, input.repositoryId),
            ),
          )
        : eq(schema.solution.scope, "workspace");
      let where = and(
        eq(schema.solution.workspaceId, ctx.workspaceId),
        scope,
        inArray(
          schema.solution.status,
          input.includeLegacy ? legacyVisibleStatuses : defaultVisibleStatuses,
        ),
        eq(schema.solution.incompatible, false),
      );
      if (input.cursor) {
        const cursorCreatedAt = new Date(input.cursor.createdAt);
        if (Number.isNaN(cursorCreatedAt.getTime())) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid list cursor" });
        }
        where = and(
          where,
          input.sort === "top"
            ? or(
                lt(schema.solution.score, input.cursor.score),
                and(
                  eq(schema.solution.score, input.cursor.score),
                  lt(schema.solution.createdAt, cursorCreatedAt),
                ),
                and(
                  eq(schema.solution.score, input.cursor.score),
                  eq(schema.solution.createdAt, cursorCreatedAt),
                  lt(schema.solution.id, input.cursor.id),
                ),
              )
            : or(
                lt(schema.solution.createdAt, cursorCreatedAt),
                and(
                  eq(schema.solution.createdAt, cursorCreatedAt),
                  lt(schema.solution.id, input.cursor.id),
                ),
              ),
        );
      }
      const rows = await withTimeout(
        ctx.db
          .select(solutionHeaderColumns)
          .from(schema.solution)
          .where(where)
          .orderBy(
            ...(input.sort === "top"
              ? [
                  desc(schema.solution.score),
                  desc(schema.solution.createdAt),
                  desc(schema.solution.id),
                ]
              : [desc(schema.solution.createdAt), desc(schema.solution.id)]),
          )
          .limit(input.limit + 1),
        DB_TIMEOUT_MS,
        "Solution list timed out",
      );
      const items = rows.slice(0, input.limit);
      const last = items.at(-1);
      const nextCursor =
        rows.length > input.limit && last
          ? { createdAt: last.createdAt.toISOString(), id: last.id, score: last.score }
          : null;
      return { items, nextCursor };
    }),

  /** Votes remain a web compatibility signal and never change verification status. */
  vote: workspaceProcedure
    .input(z.object({ id: z.string().trim().min(1).max(200), isUpvote: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const userId = getAuthenticatedUserId(ctx);
      if (!userId) {
        throw new TRPCError({ code: "UNAUTHORIZED", message: "Authentication required to vote" });
      }
      const [solutionRecord] = await ctx.db
        .select({ id: schema.solution.id })
        .from(schema.solution)
        .where(solutionVisibilityWhere(ctx.workspaceId, input.id))
        .limit(1);
      if (!solutionRecord)
        throw new TRPCError({ code: "NOT_FOUND", message: "Solution not found" });
      const [existingVote] = await ctx.db
        .select({ isUpvote: schema.solutionVote.isUpvote })
        .from(schema.solutionVote)
        .where(
          and(eq(schema.solutionVote.userId, userId), eq(schema.solutionVote.solutionId, input.id)),
        )
        .limit(1);
      if (existingVote?.isUpvote === input.isUpvote) {
        await ctx.db
          .delete(schema.solutionVote)
          .where(
            and(
              eq(schema.solutionVote.userId, userId),
              eq(schema.solutionVote.solutionId, input.id),
            ),
          );
      } else if (existingVote) {
        await ctx.db
          .update(schema.solutionVote)
          .set({ isUpvote: input.isUpvote })
          .where(
            and(
              eq(schema.solutionVote.userId, userId),
              eq(schema.solutionVote.solutionId, input.id),
            ),
          );
      } else {
        await ctx.db.insert(schema.solutionVote).values({
          userId,
          solutionId: input.id,
          isUpvote: input.isUpvote,
          createdAt: new Date(),
        });
      }
      const [voteAgg] = await ctx.db
        .select({
          score: sql<number>`coalesce(sum(case when ${schema.solutionVote.isUpvote} then 1 else -1 end), 0)`,
        })
        .from(schema.solutionVote)
        .where(eq(schema.solutionVote.solutionId, input.id));
      await ctx.db
        .update(schema.solution)
        .set({ score: voteAgg?.score ?? 0, updatedAt: new Date() })
        .where(
          and(eq(schema.solution.id, input.id), eq(schema.solution.workspaceId, ctx.workspaceId)),
        );
      return { success: true, ...(await getVoteCounts(ctx.db, input.id, userId)) };
    }),
});
