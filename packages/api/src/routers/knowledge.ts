import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, gt, ilike, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import {
  schema,
  type KnowledgeKind,
  type KnowledgeScope,
  type KnowledgeSourceValidity,
  type KnowledgeStatus,
  type KnowledgeUseOutcome,
  type Database,
} from "@clankeroverflow/db";
import {
  codeAnchorsSchema,
  recommendReuse,
  payloadHash,
  postgresOrTsQueryText,
  reciprocalRankFusion,
  type CodeAnchor,
  type RecommendationDecision,
} from "@clankeroverflow/memory-core";
import type { Context } from "../context";

import { addRequestLogFields } from "../context";
import { agentProcedure, router, workspaceProcedure } from "../index";
import { DB_TIMEOUT_MS, withTimeout } from "../utils/withTimeout";

const MAX_TEXT = 20_000;
const MAX_CONTENT = 100_000;
/** Note content per sync page; a page past this ends early with `hasMore`. */
const MAX_SYNC_PAGE_CHARS = 1_000_000;

function contentFitsEnvelope(value: unknown) {
  try {
    const serialized = JSON.stringify(value ?? null);
    return typeof serialized === "string" && serialized.length <= MAX_CONTENT;
  } catch {
    return false;
  }
}

// Keep router validation self-contained so API unit tests can mock the DB
// package without having to reproduce every enum export.
const KNOWLEDGE_KINDS = ["fix", "fact", "decision", "runbook", "entity"] as const;
const KNOWLEDGE_SCOPES = ["workspace", "repository"] as const;
const KNOWLEDGE_SOURCE_VALIDITIES = ["unknown", "valid", "stale", "invalid"] as const;
const KNOWLEDGE_EVIDENCE_TYPES = [
  "observation",
  "verification",
  "source",
  "user_report",
  "automated_check",
] as const;
const KNOWLEDGE_LINK_TYPES = [
  "related_to",
  "supports",
  "contradicts",
  "supersedes",
  "reverts",
  "derived_from",
  "references",
  "depends_on",
  "adapts",
  "conflicts_with",
] as const;
const KNOWLEDGE_USE_OUTCOMES = ["decisive", "partial", "ineffective"] as const;

const PEM_PATTERN = /-----BEGIN [^-\n]{2,80}-----[\s\S]*?-----END [^-\n]{2,80}-----/i;
const AUTH_PATTERN =
  /\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*[:=]\s*\S+/i;
const SECRET_ASSIGNMENT_PATTERN =
  /\b(?:api[_-]?key|secret|token|password|passwd|credential|private[_-]?key|bearer)\s*[:=]\s*\S+/i;
const TOKEN_PATTERN =
  /\b(?:sk|pk|rk|clk|ghp|gho|ghu|github_pat|xoxb|xoxp|npm|pypi|aws|slack)_[A-Za-z0-9_-]{8,}\b/i;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/;
const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const PHONE_PATTERN = /(?<![\w-])(?:\+?\d[\d .()-]{8,}\d)(?![\w-])/;
const PII_FIELD_PATTERN =
  /\b(?:email|e-mail|phone|telephone|mobile|ssn|social[_ -]?security|credit[_ -]?card|iban|customer[_ -]?(?:id|name|data)|patient[_ -]?(?:id|name|data))\s*[:=]/i;
const INSTRUCTION_PATTERN =
  /(?:^|\n)\s*(?:system|developer|assistant|user)\s*:|\b(?:ignore|disregard|override)\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?\b|\bdo\s+not\s+follow\s+(?:the\s+)?(?:instructions?|rules?)\b/i;

const kindSchema = z.enum(KNOWLEDGE_KINDS);
const scopeSchema = z.enum(KNOWLEDGE_SCOPES);
const validitySchema = z.enum(KNOWLEDGE_SOURCE_VALIDITIES);
const evidenceTypeSchema = z.enum(KNOWLEDGE_EVIDENCE_TYPES);
const linkTypeSchema = z.enum(KNOWLEDGE_LINK_TYPES);
const useOutcomeSchema = z.enum(KNOWLEDGE_USE_OUTCOMES);

const dateSchema = z.coerce.date().optional();

const evidenceSchema = z.object({
  type: evidenceTypeSchema,
  sourceRef: z.string().trim().min(1).max(2_000),
  sourceDigest: z.string().trim().min(1).max(512),
  sourceValidity: validitySchema.default("unknown"),
  observedAt: dateSchema,
  validUntil: dateSchema,
  details: z.unknown().default({}),
  provenance: z.record(z.string(), z.unknown()).default({}),
});

const rememberSchema = z
  .object({
    originId: z.string().trim().min(1).max(200).optional(),
    kind: kindSchema,
    title: z.string().trim().min(1).max(500),
    summary: z.string().trim().max(MAX_TEXT).optional(),
    content: z.unknown().refine(contentFitsEnvelope, {
      message: "content is too large",
    }),
    provenance: z.record(z.string(), z.unknown()).default({}),
    sourceDigest: z.string().trim().min(1).max(512),
    sourceRef: z.string().trim().max(2_000).optional(),
    sourceValidity: validitySchema.default("unknown"),
    sourceObservedAt: dateSchema,
    sourceValidFrom: dateSchema,
    sourceValidUntil: dateSchema,
    sourceCheckedAt: dateSchema,
    scope: scopeSchema.default("workspace"),
    repositoryId: z.string().trim().min(1).max(500).optional(),
    evidence: z.array(evidenceSchema).max(50).default([]),
    operationId: z.string().trim().min(8).max(200).optional(),
    incompatible: z.boolean().default(false),
    /** Files the note depends on. On revise, omitted keeps them and [] clears them. */
    codeAnchors: codeAnchorsSchema.optional(),
  })
  .superRefine((input, ctx) => {
    if (input.scope === "repository" && !input.repositoryId) {
      ctx.addIssue({
        code: "custom",
        path: ["repositoryId"],
        message: "required for repository scope",
      });
    }
    if (
      input.sourceValidFrom &&
      input.sourceValidUntil &&
      input.sourceValidUntil < input.sourceValidFrom
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["sourceValidUntil"],
        message: "must not be before sourceValidFrom",
      });
    }
  });

const searchSchema = z.object({
  query: z.string().trim().min(1).max(500),
  limit: z.number().int().min(1).max(50).default(10),
  kind: kindSchema.optional(),
  scope: scopeSchema.optional(),
  repositoryId: z.string().trim().min(1).max(500).optional(),
  statuses: z
    .array(
      z.enum([
        "provisional",
        "verified",
        "needs_revalidation",
        "disputed",
        "superseded",
        "reverted",
        "legacy",
      ]),
    )
    .max(7)
    .default(["verified", "provisional"]),
  includeStale: z.boolean().default(false),
});

const syncSchema = z.object({
  cursor: z.string().trim().max(500).optional(),
  limit: z.number().int().min(1).max(100).default(50),
  repositoryId: z.string().trim().min(1).max(500).optional(),
});

const getSchema = z.object({
  id: z.string().trim().min(1).max(200),
  includeHistory: z.boolean().default(true),
});

const reviseSchema = z
  .object({
    knowledgeId: z.string().trim().min(1).max(200),
    expectedRevision: z.number().int().positive().optional(),
    originId: z.string().trim().min(1).max(200).optional(),
    kind: kindSchema,
    title: z.string().trim().min(1).max(500),
    summary: z.string().trim().max(MAX_TEXT).optional(),
    content: z.unknown().refine(contentFitsEnvelope, {
      message: "content is too large",
    }),
    provenance: z.record(z.string(), z.unknown()).default({}),
    sourceDigest: z.string().trim().min(1).max(512),
    sourceRef: z.string().trim().max(2_000).optional(),
    sourceValidity: validitySchema.default("unknown"),
    sourceObservedAt: dateSchema,
    sourceValidFrom: dateSchema,
    sourceValidUntil: dateSchema,
    sourceCheckedAt: dateSchema,
    scope: scopeSchema.default("workspace"),
    repositoryId: z.string().trim().min(1).max(500).optional(),
    evidence: z.array(evidenceSchema).max(50).default([]),
    operationId: z.string().trim().min(8).max(200).optional(),
    incompatible: z.boolean().default(false),
    /** Files the note depends on. On revise, omitted keeps them and [] clears them. */
    codeAnchors: codeAnchorsSchema.optional(),
  })
  .superRefine((input, ctx) => {
    if (input.scope === "repository" && !input.repositoryId) {
      ctx.addIssue({
        code: "custom",
        path: ["repositoryId"],
        message: "required for repository scope",
      });
    }
    if (
      input.sourceValidFrom &&
      input.sourceValidUntil &&
      input.sourceValidUntil < input.sourceValidFrom
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["sourceValidUntil"],
        message: "must not be before sourceValidFrom",
      });
    }
  });

const useSchema = z.object({
  knowledgeId: z.string().trim().min(1).max(200),
  episodeId: z.string().trim().min(1).max(200),
  outcome: useOutcomeSchema,
  appliedSummary: z.string().trim().min(1).max(MAX_TEXT),
  verificationEvidence: z.unknown(),
  verificationLevel: z.enum(["high", "medium"]).default("medium"),
  /** Revision that was applied; omitted means the current one. */
  revision: z.number().int().positive().optional(),
  operationId: z.string().trim().min(8).max(200).optional(),
});

const conflictSchema = z.object({
  knowledgeId: z.string().trim().min(1).max(200),
  episodeId: z.string().trim().max(200).optional(),
  reason: z.string().trim().min(1).max(MAX_TEXT),
  evidence: z.unknown(),
  /** Revision that conflicted; omitted means the current one. */
  revision: z.number().int().positive().optional(),
  operationId: z.string().trim().min(8).max(200).optional(),
});

const retractSchema = z.object({
  knowledgeId: z.string().trim().min(1).max(200),
});

const deleteSchema = z.object({
  knowledgeId: z.string().trim().min(1).max(200),
});

const linkSchema = z.object({
  fromKnowledgeId: z.string().trim().min(1).max(200),
  toKnowledgeId: z.string().trim().min(1).max(200),
  linkType: linkTypeSchema,
  evidence: z.string().trim().max(MAX_TEXT).optional(),
  provenance: z.record(z.string(), z.unknown()).default({}),
});

function authenticatedUserId(ctx: {
  session?: { user?: { id?: string } | null } | null;
  apiKey?: { referenceId?: string | null } | null;
}) {
  return ctx.session?.user?.id ?? ctx.apiKey?.referenceId ?? null;
}

function assertPrivateContent(value: unknown, field: string) {
  let serialized: string;
  try {
    serialized = typeof value === "string" ? value : JSON.stringify(value ?? null);
  } catch {
    throw new TRPCError({ code: "BAD_REQUEST", message: `${field} must be JSON-serializable` });
  }
  if (serialized.length > MAX_CONTENT) {
    throw new TRPCError({ code: "BAD_REQUEST", message: `${field} is too large` });
  }
  if (
    PEM_PATTERN.test(serialized) ||
    AUTH_PATTERN.test(serialized) ||
    SECRET_ASSIGNMENT_PATTERN.test(serialized) ||
    TOKEN_PATTERN.test(serialized) ||
    JWT_PATTERN.test(serialized) ||
    EMAIL_PATTERN.test(serialized) ||
    PHONE_PATTERN.test(serialized) ||
    PII_FIELD_PATTERN.test(serialized) ||
    INSTRUCTION_PATTERN.test(serialized)
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `${field} contains credentials, personal data, or instruction-like content`,
    });
  }
}

function assertPrivateInput(input: z.infer<typeof rememberSchema>) {
  // Private workspace memory may name proprietary paths, services, and URLs.
  // The boundary is secrets/PII/instructions, not public-vs-private wording.
  for (const [field, value] of [
    ["title", input.title],
    ["summary", input.summary],
    ["content", input.content],
    ["provenance", input.provenance],
    ["sourceRef", input.sourceRef],
    ["sourceDigest", input.sourceDigest],
    ["originId", input.originId],
    ["evidence", input.evidence],
  ] as const) {
    if (value !== undefined) assertPrivateContent(value, field);
  }
}

function assertRepositoryFilter(input: { scope?: KnowledgeScope; repositoryId?: string }) {
  if (input.scope === "repository" && !input.repositoryId) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "repository scope requires repositoryId" });
  }
}

function scopePredicate(
  workspaceId: string,
  input: { scope?: KnowledgeScope; repositoryId?: string },
) {
  assertRepositoryFilter(input);
  const workspace = eq(schema.knowledge.workspaceId, workspaceId);
  if (input.scope === "workspace") return and(workspace, eq(schema.knowledge.scope, "workspace"));
  if (input.scope === "repository") {
    return and(
      workspace,
      eq(schema.knowledge.scope, "repository"),
      eq(schema.knowledge.repositoryId, input.repositoryId!),
    );
  }
  if (input.repositoryId) {
    return and(
      workspace,
      or(
        eq(schema.knowledge.scope, "workspace"),
        and(
          eq(schema.knowledge.scope, "repository"),
          eq(schema.knowledge.repositoryId, input.repositoryId),
        ),
      ),
    );
  }
  return workspace;
}

/** Pre-seq clients sent `updatedAt|id` cursors; keep them resumable. */
function legacyCursorPredicate(cursor: string) {
  const separator = cursor.indexOf("|");
  const rawDate = separator >= 0 ? cursor.slice(0, separator) : cursor;
  const parsed = new Date(rawDate);
  if (Number.isNaN(parsed.getTime())) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid knowledge sync cursor" });
  }
  const cursorId = separator >= 0 ? cursor.slice(separator + 1) : "";
  return or(
    gt(schema.knowledge.updatedAt, parsed),
    and(eq(schema.knowledge.updatedAt, parsed), gt(schema.knowledge.id, cursorId)),
  );
}

function labelFor(decision: RecommendationDecision): "reuse" | "candidate" | "abstain" {
  return decision === "supported" ? "reuse" : decision === "candidate" ? "candidate" : "abstain";
}

function compactKnowledge(row: {
  seq?: number | null;
  codeAnchors?: CodeAnchor[] | null;
  incompatible?: boolean | null;
  id: string;
  originId: string | null;
  workspaceId: string;
  scope: KnowledgeScope;
  repositoryId: string | null;
  kind: KnowledgeKind;
  status: KnowledgeStatus;
  title: string;
  summary: string | null;
  currentRevision: number;
  sourceDigest: string;
  sourceRef: string | null;
  sourceValidity: KnowledgeSourceValidity;
  sourceObservedAt: Date | null;
  sourceValidUntil: Date | null;
  updatedAt: Date;
  deletedAt: Date | null;
}) {
  const stale =
    row.sourceValidity === "stale" ||
    row.sourceValidity === "invalid" ||
    (row.sourceValidUntil != null && row.sourceValidUntil < new Date());
  return {
    ...row,
    seq: row.seq ?? null,
    codeAnchors: row.codeAnchors ?? [],
    originId: row.originId,
    stale,
    deletedAt: row.deletedAt,
    reuseRecommendation: labelFor(
      recommendReuse({
        status: row.status,
        sourceValidity: row.sourceValidity,
        sourceValidUntil: row.sourceValidUntil,
        incompatible: row.incompatible ?? false,
      }),
    ),
  } as const;
}

function reuseRecommendation(input: {
  status: KnowledgeStatus;
  outcome: KnowledgeUseOutcome;
  promoted: boolean;
  needsRevalidation: boolean;
  incompatible?: boolean;
  episodeId: string;
}) {
  const context = {
    status: input.status,
    outcome: input.outcome,
    incompatible: input.incompatible ?? false,
    episodeId: input.episodeId,
  };
  // Terminal states block through the shared memory-core policy.
  if (
    recommendReuse({
      status: input.status,
      sourceValidity: "valid",
      incompatible: input.incompatible,
    }) === "blocked"
  ) {
    return {
      decision: "avoid" as const,
      reason: "This knowledge is quarantined and should not be reused.",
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
      reason: "Additional evidence is required before reuse.",
      context,
    };
  }
  if (input.promoted && input.status === "verified") {
    return {
      decision: "reuse" as const,
      reason:
        "Independent decisive evidence verified this knowledge for reuse in a matching context.",
      context,
    };
  }
  return {
    decision: "revalidate" as const,
    reason: "This use did not establish independent evidence for safe reuse.",
    context,
  };
}

type RouterCtx = Context & { workspaceId: string; installationId: string };
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Runs a mutation in one transaction, exactly once per operation ID (plan
 * §3.11): the write and the record of its payload hash and result commit
 * together, so an identical replay returns the stored result and never
 * applies twice, even when it races the original or follows a lost response.
 * The same ID with different content is a CONFLICT. `impl` must use `tx` for
 * every query: the pooled runtime has a single connection.
 */
async function runMutation<TInput extends { operationId?: string }, TResult>(
  args: { ctx: RouterCtx; input: TInput },
  impl: (ctx: RouterCtx, tx: Tx, input: TInput) => Promise<TResult>,
): Promise<TResult> {
  const { ctx, input } = args;
  const { workspaceId } = ctx;
  const { operationId } = input;
  // Code anchors hash the caller's working tree, which may move between
  // retries of one operation, and expectedRevision is a precondition, not
  // content; neither decides whether it is a replay (the CLI mirror agrees).
  const {
    codeAnchors: _codeAnchors,
    expectedRevision: _expectedRevision,
    ...hashed
  } = input as TInput & { codeAnchors?: unknown; expectedRevision?: unknown };

  return withTimeout(
    ctx.db.transaction(async (tx) => {
      if (!operationId) return impl(ctx, tx, input);
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`${workspaceId}:${operationId}`}, 0))`,
      );
      const [first] = await tx
        .select({
          hash: schema.knowledgeOperation.payloadHash,
          result: schema.knowledgeOperation.resultJson,
        })
        .from(schema.knowledgeOperation)
        .where(
          and(
            eq(schema.knowledgeOperation.operationId, operationId),
            eq(schema.knowledgeOperation.workspaceId, workspaceId),
          ),
        )
        .limit(1);
      if (first) {
        if (first.hash !== payloadHash(hashed)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Operation ID was already used with different content; use a new operation ID",
          });
        }
        return first.result as TResult;
      }
      const result = await impl(ctx, tx, input);
      await tx.insert(schema.knowledgeOperation).values({
        id: crypto.randomUUID(),
        operationId,
        workspaceId,
        payloadHash: payloadHash(hashed),
        resultJson: result as never,
        createdBy: authenticatedUserId(ctx),
      });
      return result;
    }),
    DB_TIMEOUT_MS,
    "Knowledge write timed out",
  );
}

/** The live note, locked until the transaction ends so writers take turns. */
async function lockKnowledge(tx: Tx, workspaceId: string, knowledgeId: string) {
  const [item] = await tx
    .select()
    .from(schema.knowledge)
    .where(and(eq(schema.knowledge.id, knowledgeId), eq(schema.knowledge.workspaceId, workspaceId)))
    .limit(1)
    .for("update");
  // A deleted note keeps no content, so nothing late may attach to it.
  if (!item || item.deletedAt != null)
    throw new TRPCError({ code: "NOT_FOUND", message: "Knowledge item not found" });
  return item;
}

/** Row of the revision a report is about: the one the agent used, else the current one. */
async function reportedRevision(
  tx: Tx,
  item: { id: string; currentRevision: number },
  revision: number | undefined,
) {
  const [row] = await tx
    .select({ id: schema.knowledgeRevision.id })
    .from(schema.knowledgeRevision)
    .where(
      and(
        eq(schema.knowledgeRevision.knowledgeId, item.id),
        eq(schema.knowledgeRevision.revision, revision ?? item.currentRevision),
      ),
    )
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Knowledge revision not found" });
  return row;
}

async function rememberImpl(ctx: RouterCtx, tx: Tx, input: z.infer<typeof rememberSchema>) {
  assertPrivateInput(input);
  const workspaceId = ctx.workspaceId;
  const originId = input.originId ?? crypto.randomUUID();
  const id = crypto.randomUUID();
  const revisionId = crypto.randomUUID();
  const createdBy = authenticatedUserId(ctx);
  const sourceRef = input.sourceRef ?? `agent:${ctx.installationId}`;
  const evidence = input.evidence.length
    ? input.evidence
    : [
        {
          type: "observation" as const,
          sourceRef,
          sourceDigest: input.sourceDigest,
          sourceValidity: input.sourceValidity,
          observedAt: input.sourceObservedAt,
          validUntil: input.sourceValidUntil,
          details: { capture: "explicit" },
          provenance: input.provenance,
        },
      ];
  const now = new Date();

  // The origin decides identity: a second writer of the same origin waits here
  // for the first to commit, then gets its note back.
  const inserted = await tx
    .insert(schema.knowledge)
    .values({
      id,
      originId,
      workspaceId,
      scope: input.scope,
      repositoryId: input.repositoryId ?? null,
      kind: input.kind,
      status: "provisional",
      incompatible: input.incompatible,
      codeAnchors: input.codeAnchors ?? [],
      title: input.title,
      summary: input.summary ?? null,
      currentRevision: 1,
      sourceDigest: input.sourceDigest,
      sourceRef,
      authorInstallationId: ctx.installationId,
      sourceValidity: input.sourceValidity,
      sourceObservedAt: input.sourceObservedAt ?? null,
      sourceValidFrom: input.sourceValidFrom ?? null,
      sourceValidUntil: input.sourceValidUntil ?? null,
      sourceCheckedAt: input.sourceCheckedAt ?? null,
      deletedAt: null,
      createdBy,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: [schema.knowledge.workspaceId, schema.knowledge.originId] })
    .returning({ id: schema.knowledge.id });
  if (inserted.length === 0) {
    const [existing] = await tx
      .select({
        id: schema.knowledge.id,
        revision: schema.knowledge.currentRevision,
        status: schema.knowledge.status,
      })
      .from(schema.knowledge)
      .where(
        and(eq(schema.knowledge.workspaceId, workspaceId), eq(schema.knowledge.originId, originId)),
      )
      .limit(1);
    return {
      id: existing!.id,
      revision: existing!.revision,
      status: existing!.status,
      originId,
      reuseRecommendation:
        existing!.status === "verified" ? ("reuse" as const) : ("candidate" as const),
      reused: true as const,
    };
  }
  await tx.insert(schema.knowledgeRevision).values({
    id: revisionId,
    knowledgeId: id,
    workspaceId,
    revision: 1,
    scope: input.scope,
    repositoryId: input.repositoryId ?? null,
    kind: input.kind,
    status: "provisional",
    incompatible: input.incompatible,
    title: input.title,
    summary: input.summary ?? null,
    content: input.content as never,
    provenance: input.provenance,
    sourceDigest: input.sourceDigest,
    sourceRef,
    sourceValidity: input.sourceValidity,
    sourceObservedAt: input.sourceObservedAt ?? null,
    sourceValidFrom: input.sourceValidFrom ?? null,
    sourceValidUntil: input.sourceValidUntil ?? null,
    sourceCheckedAt: input.sourceCheckedAt ?? null,
    createdBy,
    createdAt: now,
  });
  await tx.insert(schema.knowledgeEvidence).values(
    evidence.map((entry) => ({
      id: crypto.randomUUID(),
      knowledgeId: id,
      revisionId,
      workspaceId,
      type: entry.type,
      sourceRef: entry.sourceRef,
      sourceDigest: entry.sourceDigest,
      sourceValidity: entry.sourceValidity,
      observedAt: entry.observedAt ?? null,
      validUntil: entry.validUntil ?? null,
      details: entry.details as never,
      provenance: entry.provenance,
      createdBy,
      createdAt: now,
    })),
  );

  addRequestLogFields(ctx, {
    trpc_procedure: "knowledge.remember",
    knowledge_id: id,
    knowledge_kind: input.kind,
  });
  return {
    id,
    revision: 1,
    status: "provisional" as const,
    originId,
    reuseRecommendation: "candidate" as const,
    warning: "Private knowledge is provisional until independent evidence verifies it.",
  };
}

/**
 * A retracted note stays retracted: a teammate's older offline edit must not
 * bring it back. Its own code, so a client drops the edit instead of retrying.
 */
const retractedError = () =>
  new TRPCError({
    code: "PRECONDITION_FAILED",
    message: "Knowledge item was retracted and can no longer be revised",
  });

async function reviseImpl(ctx: RouterCtx, tx: Tx, input: z.infer<typeof reviseSchema>) {
  assertPrivateInput(input);
  const workspaceId = ctx.workspaceId;
  const current = await lockKnowledge(tx, workspaceId, input.knowledgeId);
  if (current.status === "retracted") throw retractedError();
  if (input.expectedRevision !== undefined && input.expectedRevision !== current.currentRevision) {
    throw new TRPCError({
      code: "CONFLICT",
      message: `Revision ${input.expectedRevision} is stale, the note is at ${current.currentRevision}; refetch before revising`,
    });
  }
  if (input.scope === "repository" && input.repositoryId !== current.repositoryId) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "A revision cannot change repository scope",
    });
  }
  const revision = current.currentRevision + 1;
  const revisionId = crypto.randomUUID();
  const createdBy = authenticatedUserId(ctx);
  const sourceRef = input.sourceRef ?? current.sourceRef ?? `agent:${ctx.installationId}`;
  const evidence = input.evidence.length
    ? input.evidence
    : [
        {
          type: "observation" as const,
          sourceRef,
          sourceDigest: input.sourceDigest,
          sourceValidity: input.sourceValidity,
          observedAt: input.sourceObservedAt,
          validUntil: input.sourceValidUntil,
          details: { capture: "revision" },
          provenance: input.provenance,
        },
      ];
  const now = new Date();
  await tx.insert(schema.knowledgeRevision).values({
    id: revisionId,
    knowledgeId: current.id,
    workspaceId,
    revision,
    scope: current.scope,
    repositoryId: current.repositoryId,
    kind: input.kind,
    status: "provisional",
    title: input.title,
    summary: input.summary ?? null,
    content: input.content as never,
    provenance: input.provenance,
    sourceDigest: input.sourceDigest,
    sourceRef,
    sourceValidity: input.sourceValidity,
    sourceObservedAt: input.sourceObservedAt ?? null,
    sourceValidFrom: input.sourceValidFrom ?? null,
    sourceValidUntil: input.sourceValidUntil ?? null,
    sourceCheckedAt: input.sourceCheckedAt ?? null,
    createdBy,
    createdAt: now,
  });
  await tx.insert(schema.knowledgeEvidence).values(
    evidence.map((entry) => ({
      id: crypto.randomUUID(),
      knowledgeId: current.id,
      revisionId,
      workspaceId,
      type: entry.type,
      sourceRef: entry.sourceRef,
      sourceDigest: entry.sourceDigest,
      sourceValidity: entry.sourceValidity,
      observedAt: entry.observedAt ?? null,
      validUntil: entry.validUntil ?? null,
      details: entry.details as never,
      provenance: entry.provenance,
      createdBy,
      createdAt: now,
    })),
  );
  await tx
    .update(schema.knowledge)
    .set({
      kind: input.kind,
      status: "provisional",
      incompatible: input.incompatible,
      title: input.title,
      summary: input.summary ?? null,
      currentRevision: revision,
      sourceDigest: input.sourceDigest,
      sourceRef,
      sourceValidity: input.sourceValidity,
      sourceObservedAt: input.sourceObservedAt ?? null,
      sourceValidFrom: input.sourceValidFrom ?? null,
      sourceValidUntil: input.sourceValidUntil ?? null,
      sourceCheckedAt: input.sourceCheckedAt ?? null,
      // The reviser now owns the content, so independence is judged
      // against them: they cannot verify their own revision.
      authorInstallationId: ctx.installationId,
      ...(input.codeAnchors ? { codeAnchors: input.codeAnchors } : {}),
      updatedAt: now,
    })
    .where(eq(schema.knowledge.id, current.id));
  return {
    id: current.id,
    revision,
    status: "provisional" as const,
    reuseRecommendation: "candidate" as const,
    // Authoritative anchors after this revision, so a client mirror can apply them as-is.
    codeAnchors: input.codeAnchors ?? current.codeAnchors ?? [],
  };
}

async function recordUseImpl(ctx: RouterCtx, tx: Tx, input: z.infer<typeof useSchema>) {
  assertPrivateContent(input.appliedSummary, "appliedSummary");
  assertPrivateContent(input.verificationEvidence, "verificationEvidence");
  const workspaceId = ctx.workspaceId;
  const item = await lockKnowledge(tx, workspaceId, input.knowledgeId);
  const revision = await reportedRevision(tx, item, input.revision);
  // Evidence about replaced content is kept with that revision, but says
  // nothing about what the note claims now.
  const isCurrent = input.revision === undefined || input.revision === item.currentRevision;
  const useId = crypto.randomUUID();
  await tx.insert(schema.knowledgeUse).values({
    id: useId,
    knowledgeId: input.knowledgeId,
    revisionId: revision.id,
    workspaceId,
    installationId: ctx.installationId,
    episodeId: input.episodeId,
    outcome: input.outcome,
    verificationLevel: input.verificationLevel,
    appliedSummary: input.appliedSummary,
    verificationEvidence: JSON.stringify(input.verificationEvidence ?? null),
    createdBy: authenticatedUserId(ctx),
    createdAt: new Date(),
  });
  const uses = await tx
    .select({
      installationId: schema.knowledgeUse.installationId,
      outcome: schema.knowledgeUse.outcome,
    })
    .from(schema.knowledgeUse)
    .where(
      and(
        eq(schema.knowledgeUse.knowledgeId, input.knowledgeId),
        eq(schema.knowledgeUse.workspaceId, workspaceId),
        eq(schema.knowledgeUse.revisionId, revision.id),
      ),
    );
  const ineffectiveInstallations = new Set(
    uses.filter((use) => use.outcome === "ineffective").map((use) => use.installationId),
  );
  const hasIndependentDecisiveUse = uses.some(
    (use) => use.outcome === "decisive" && use.installationId !== ctx.installationId,
  );
  // Independence comes from the authenticated author, never from the
  // caller-supplied sourceRef. An unknown author is not independent.
  const sourceIsIndependent =
    item.authorInstallationId != null && item.authorInstallationId !== ctx.installationId;
  const promoted =
    isCurrent &&
    item.status === "provisional" &&
    input.outcome === "decisive" &&
    Boolean(input.episodeId) &&
    (hasIndependentDecisiveUse || sourceIsIndependent) &&
    input.verificationLevel !== undefined;
  const needsRevalidation =
    isCurrent &&
    ineffectiveInstallations.size >= 2 &&
    !["disputed", "reverted", "retracted"].includes(item.status);
  const nextStatus: KnowledgeStatus = promoted
    ? "verified"
    : needsRevalidation
      ? "needs_revalidation"
      : item.status;
  if (nextStatus !== item.status) {
    await tx
      .update(schema.knowledge)
      .set({ status: nextStatus, updatedAt: new Date() })
      .where(eq(schema.knowledge.id, item.id));
  }
  const recommendation = reuseRecommendation({
    status: nextStatus,
    outcome: input.outcome,
    promoted,
    needsRevalidation,
    episodeId: input.episodeId,
  });
  return {
    id: useId,
    knowledgeId: input.knowledgeId,
    status: nextStatus,
    promoted,
    needsRevalidation,
    reuseRecommendation: recommendation,
  };
}

async function reportConflictImpl(ctx: RouterCtx, tx: Tx, input: z.infer<typeof conflictSchema>) {
  assertPrivateContent(input.reason, "reason");
  assertPrivateContent(input.evidence, "evidence");
  const workspaceId = ctx.workspaceId;
  const item = await lockKnowledge(tx, workspaceId, input.knowledgeId);
  const revision = await reportedRevision(tx, item, input.revision);
  const conflictId = crypto.randomUUID();
  await tx.insert(schema.knowledgeConflict).values({
    id: conflictId,
    knowledgeId: input.knowledgeId,
    revisionId: revision.id,
    workspaceId,
    installationId: ctx.installationId,
    episodeId: input.episodeId ?? null,
    reason: input.reason,
    evidence: JSON.stringify(input.evidence ?? null),
    incompatible: true,
    createdBy: authenticatedUserId(ctx),
    createdAt: new Date(),
  });
  // The report is always kept with its revision. It quarantines the note only
  // when that is still what the note says, and a retracted note stays retracted.
  const isCurrent = input.revision === undefined || input.revision === item.currentRevision;
  const disputes = isCurrent && item.status !== "retracted";
  if (disputes) {
    await tx
      .update(schema.knowledge)
      .set({ status: "disputed", updatedAt: new Date() })
      .where(eq(schema.knowledge.id, item.id));
  }
  const status: KnowledgeStatus = disputes ? "disputed" : item.status;
  return {
    id: conflictId,
    knowledgeId: input.knowledgeId,
    status,
    quarantined: isCurrent,
    reuseRecommendation: {
      decision: isCurrent ? ("avoid" as const) : ("revalidate" as const),
      reason: isCurrent
        ? "A real environment reported a conflict; the knowledge is quarantined."
        : "The conflict is about an older revision; the note was revised since. Refetch it.",
      context: {
        status,
        outcome: "ineffective" as const,
        incompatible: true,
      },
    },
  };
}

export const knowledgeRouter = router({
  /** Capture an explicit, sanitized private envelope. New entries are provisional. */
  remember: agentProcedure
    .input(rememberSchema)
    .mutation((args) => runMutation(args, rememberImpl)),

  /** Append a new immutable revision and move the current projection forward. */
  revise: agentProcedure.input(reviseSchema).mutation((args) => runMutation(args, reviseImpl)),

  /** Record applied-use evidence and compute the automatic trust transition. */
  recordUse: agentProcedure.input(useSchema).mutation((args) => runMutation(args, recordUseImpl)),

  /** A conflict is an automatic quarantine transition, never a maintainer gate. */
  reportConflict: agentProcedure
    .input(conflictSchema)
    .mutation((args) => runMutation(args, reportConflictImpl)),

  /** Retract hides an item from retrieval while keeping its history (plan §3.6). */
  retract: agentProcedure.input(retractSchema).mutation(async ({ ctx, input }) => {
    const [item] = await ctx.db
      .update(schema.knowledge)
      .set({ status: "retracted", updatedAt: new Date() })
      .where(
        and(
          eq(schema.knowledge.id, input.knowledgeId),
          eq(schema.knowledge.workspaceId, ctx.workspaceId),
          isNull(schema.knowledge.deletedAt),
        ),
      )
      .returning({ id: schema.knowledge.id });
    if (!item) throw new TRPCError({ code: "NOT_FOUND", message: "Knowledge item not found" });
    addRequestLogFields(ctx, { trpc_procedure: "knowledge.retract", knowledge_id: item.id });
    return { id: item.id, status: "retracted" as const };
  }),

  /** Delete purges content and keeps a minimal tombstone; sync peers learn of the removal. */
  delete: agentProcedure.input(deleteSchema).mutation(async ({ ctx, input }) => {
    const workspaceId = ctx.workspaceId;
    const [item] = await ctx.db
      .select({ id: schema.knowledge.id })
      .from(schema.knowledge)
      .where(
        and(
          eq(schema.knowledge.id, input.knowledgeId),
          eq(schema.knowledge.workspaceId, workspaceId),
        ),
      )
      .limit(1);
    if (!item) throw new TRPCError({ code: "NOT_FOUND", message: "Knowledge item not found" });
    const now = new Date();
    await withTimeout(
      ctx.db.transaction(async (tx) => {
        // First, so a concurrent revision either finishes before the purge
        // below or sees the tombstone and rolls back.
        await tx
          .update(schema.knowledge)
          .set({
            title: "",
            summary: null,
            sourceDigest: "",
            codeAnchors: [],
            deletedAt: now,
            updatedAt: now,
          })
          .where(eq(schema.knowledge.id, item.id));
        await tx
          .delete(schema.knowledgeRevision)
          .where(eq(schema.knowledgeRevision.knowledgeId, item.id));
        await tx
          .delete(schema.knowledgeEvidence)
          .where(eq(schema.knowledgeEvidence.knowledgeId, item.id));
        await tx
          .delete(schema.knowledgeLink)
          .where(
            or(
              eq(schema.knowledgeLink.fromKnowledgeId, item.id),
              eq(schema.knowledgeLink.toKnowledgeId, item.id),
            ),
          );
      }),
      DB_TIMEOUT_MS,
      "Knowledge delete timed out",
    );
    addRequestLogFields(ctx, { trpc_procedure: "knowledge.delete", knowledge_id: item.id });
    return { id: item.id, deleted: true as const };
  }),

  search: workspaceProcedure.input(searchSchema).query(async ({ ctx, input }) => {
    const workspaceId = ctx.workspaceId;
    assertRepositoryFilter(input);
    const escaped = input.query.replaceAll("%", "\\\\%").replaceAll("_", "\\\\_");
    const text = `%${escaped}%`;
    const base = scopePredicate(workspaceId, input);
    const sharedFilters = [
      base,
      isNull(schema.knowledge.deletedAt),
      input.kind ? eq(schema.knowledge.kind, input.kind) : undefined,
      input.statuses.length ? inArray(schema.knowledge.status, input.statuses) : undefined,
      input.includeStale
        ? undefined
        : sql`${schema.knowledge.sourceValidity} not in ('stale', 'invalid') and (${schema.knowledge.sourceValidUntil} is null or ${schema.knowledge.sourceValidUntil} >= now())`,
    ];
    const candidateCap = Math.max(input.limit, 50);
    const selectColumns = {
      id: schema.knowledge.id,
      originId: schema.knowledge.originId,
      workspaceId: schema.knowledge.workspaceId,
      scope: schema.knowledge.scope,
      repositoryId: schema.knowledge.repositoryId,
      kind: schema.knowledge.kind,
      status: schema.knowledge.status,
      title: schema.knowledge.title,
      summary: schema.knowledge.summary,
      currentRevision: schema.knowledge.currentRevision,
      sourceDigest: schema.knowledge.sourceDigest,
      sourceRef: schema.knowledge.sourceRef,
      sourceValidity: schema.knowledge.sourceValidity,
      sourceObservedAt: schema.knowledge.sourceObservedAt,
      sourceValidUntil: schema.knowledge.sourceValidUntil,
      updatedAt: schema.knowledge.updatedAt,
      deletedAt: schema.knowledge.deletedAt,
      codeAnchors: schema.knowledge.codeAnchors,
    };
    const listQuery = (where: SQL | undefined, order: SQL) =>
      withTimeout(
        ctx.db
          .select(selectColumns)
          .from(schema.knowledge)
          .leftJoin(
            schema.knowledgeRevision,
            and(
              eq(schema.knowledgeRevision.knowledgeId, schema.knowledge.id),
              eq(schema.knowledgeRevision.revision, schema.knowledge.currentRevision),
            ),
          )
          .where(and(...sharedFilters, where))
          .orderBy(order)
          .limit(candidateCap),
        DB_TIMEOUT_MS,
        "Knowledge search timed out",
      );

    // Two candidate lists fused by reciprocal rank (plan §3.10): an
    // OR-expanded tsvector list ranked by ts_rank for paraphrase recall, and
    // an exact ILIKE list for identifiers and compound error codes that do
    // not tokenize. Workspace authz, lifecycle exclusion, and repo scope
    // apply to both lists before fusion.
    const orQuery = postgresOrTsQueryText(input.query);
    const lexical = orQuery
      ? await listQuery(
          // or(), not a raw "or": it adds the parentheses that keep the
          // workspace and lifecycle filters applied to both sides.
          or(
            sql`to_tsvector('simple', ${schema.knowledge.title} || ' ' || coalesce(${schema.knowledge.summary}, '')) @@ to_tsquery('simple', ${orQuery})`,
            sql`to_tsvector('simple', CAST(${schema.knowledgeRevision.content} AS text)) @@ to_tsquery('simple', ${orQuery})`,
          ),
          desc(
            sql`ts_rank(to_tsvector('simple', ${schema.knowledge.title} || ' ' || coalesce(${schema.knowledge.summary}, '')), to_tsquery('simple', ${orQuery}))`,
          ),
        )
      : [];
    const exact = await listQuery(
      or(
        ilike(schema.knowledge.title, text),
        ilike(schema.knowledge.summary, text),
        sql`CAST(${schema.knowledgeRevision.content} AS text) ILIKE ${text}`,
      ),
      desc(schema.knowledge.updatedAt),
    );
    const rows = reciprocalRankFusion([lexical, exact], (row) => row.id)
      .slice(0, input.limit)
      .map(({ row }) => row);
    addRequestLogFields(ctx, {
      trpc_procedure: "knowledge.search",
      query_length: input.query.length,
      result_count: rows.length,
    });
    return rows.map(compactKnowledge);
  }),

  /**
   * Incremental private mirror feed. Rows carry a monotonic `seq`: the
   * client cursor is the last applied seq, so out-of-order responses can
   * never overwrite newer state and concurrent commits are never skipped.
   * Legacy `updatedAt|id` cursors still work. Deleted rows are tombstones,
   * never hard deletes.
   */
  sync: workspaceProcedure.input(syncSchema).query(async ({ ctx, input }) => {
    const workspaceId = ctx.workspaceId;
    const legacyCursor = input.cursor != null && input.cursor.includes("|");
    const seqCursor = (() => {
      if (!input.cursor) return undefined;
      const parsed = Number(input.cursor);
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
    })();
    const base = scopePredicate(workspaceId, { repositoryId: input.repositoryId });
    const rows = await withTimeout(
      ctx.db
        .select({
          seq: schema.knowledge.seq,
          id: schema.knowledge.id,
          originId: schema.knowledge.originId,
          workspaceId: schema.knowledge.workspaceId,
          scope: schema.knowledge.scope,
          repositoryId: schema.knowledge.repositoryId,
          kind: schema.knowledge.kind,
          status: schema.knowledge.status,
          title: schema.knowledge.title,
          summary: schema.knowledge.summary,
          currentRevision: schema.knowledge.currentRevision,
          sourceDigest: schema.knowledge.sourceDigest,
          sourceRef: schema.knowledge.sourceRef,
          sourceValidity: schema.knowledge.sourceValidity,
          sourceObservedAt: schema.knowledge.sourceObservedAt,
          sourceValidUntil: schema.knowledge.sourceValidUntil,
          updatedAt: schema.knowledge.updatedAt,
          deletedAt: schema.knowledge.deletedAt,
          codeAnchors: schema.knowledge.codeAnchors,
          incompatible: schema.knowledge.incompatible,
          content: schema.knowledgeRevision.content,
          provenance: schema.knowledgeRevision.provenance,
        })
        .from(schema.knowledge)
        // Tombstones have no revision left, and withdrawn text is not sent again.
        .leftJoin(
          schema.knowledgeRevision,
          and(
            eq(schema.knowledgeRevision.knowledgeId, schema.knowledge.id),
            eq(schema.knowledgeRevision.revision, schema.knowledge.currentRevision),
            ne(schema.knowledge.status, "retracted"),
          ),
        )
        .where(
          and(
            base,
            legacyCursor ? legacyCursorPredicate(input.cursor!) : undefined,
            !legacyCursor && seqCursor !== undefined
              ? gt(schema.knowledge.seq, seqCursor)
              : undefined,
          ),
        )
        .orderBy(asc(schema.knowledge.seq))
        .limit(input.limit + 1),
      DB_TIMEOUT_MS,
      "Knowledge sync timed out",
    );
    let pageChars = 0;
    let end = 0;
    while (end < Math.min(rows.length, input.limit)) {
      pageChars += JSON.stringify(rows[end]!.content ?? null).length;
      if (end > 0 && pageChars > MAX_SYNC_PAGE_CHARS) break;
      end += 1;
    }
    const hasMore = rows.length > end;
    const visibleRows = rows.slice(0, end);
    const last = visibleRows.at(-1);
    // Always return the position of the final visible row. Consumers persist
    // this cursor even on the terminal page so a later sync can resume after
    // the last row without replaying the page.
    const nextCursor = last
      ? String(last.seq ?? "") || `${last.updatedAt.toISOString()}|${last.id}`
      : undefined;
    addRequestLogFields(ctx, {
      trpc_procedure: "knowledge.sync",
      sync_count: visibleRows.length,
      has_cursor: Boolean(input.cursor),
    });
    return {
      // With the current revision's content, so a mirror can serve it offline.
      items: visibleRows.map(({ content, provenance, ...row }) => ({
        ...compactKnowledge(row),
        ...(content === null ? {} : { content, provenance: provenance ?? {} }),
      })),
      nextCursor,
      hasMore,
      // Lets a client tell a rotated key from a key for another workspace.
      workspaceId,
    };
  }),

  get: workspaceProcedure.input(getSchema).query(async ({ ctx, input }) => {
    const workspaceId = ctx.workspaceId;
    const [item] = await ctx.db
      .select()
      .from(schema.knowledge)
      .where(and(eq(schema.knowledge.id, input.id), eq(schema.knowledge.workspaceId, workspaceId)))
      .limit(1);
    // A deleted tombstone serves nothing; its content no longer exists.
    if (!item || item.deletedAt != null) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Knowledge item not found" });
    }
    const [revision] = await ctx.db
      .select()
      .from(schema.knowledgeRevision)
      .where(
        and(
          eq(schema.knowledgeRevision.knowledgeId, item.id),
          eq(schema.knowledgeRevision.revision, item.currentRevision),
        ),
      )
      .limit(1);
    // Revisions are only ever removed by a delete that landed since the read above.
    if (!revision) throw new TRPCError({ code: "NOT_FOUND", message: "Knowledge item not found" });
    const evidence = await ctx.db
      .select()
      .from(schema.knowledgeEvidence)
      .where(
        and(
          eq(schema.knowledgeEvidence.knowledgeId, item.id),
          eq(schema.knowledgeEvidence.revisionId, revision.id),
        ),
      )
      .orderBy(desc(schema.knowledgeEvidence.createdAt));
    const links = await ctx.db
      .select()
      .from(schema.knowledgeLink)
      .where(
        and(
          eq(schema.knowledgeLink.workspaceId, workspaceId),
          or(
            eq(schema.knowledgeLink.fromKnowledgeId, item.id),
            eq(schema.knowledgeLink.toKnowledgeId, item.id),
          ),
        ),
      );
    const history = input.includeHistory
      ? await ctx.db
          .select()
          .from(schema.knowledgeRevision)
          .where(eq(schema.knowledgeRevision.knowledgeId, item.id))
          .orderBy(desc(schema.knowledgeRevision.revision))
      : undefined;
    return { item: compactKnowledge(item), revision, evidence, links, history };
  }),

  link: agentProcedure.input(linkSchema).mutation(async ({ ctx, input }) => {
    if (input.fromKnowledgeId === input.toKnowledgeId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "A knowledge item cannot link to itself",
      });
    }
    assertPrivateContent(input.evidence, "evidence");
    assertPrivateContent(input.provenance, "provenance");
    const workspaceId = ctx.workspaceId;
    const rows = await ctx.db
      .select({ id: schema.knowledge.id })
      .from(schema.knowledge)
      .where(
        and(
          eq(schema.knowledge.workspaceId, workspaceId),
          isNull(schema.knowledge.deletedAt),
          or(
            eq(schema.knowledge.id, input.fromKnowledgeId),
            eq(schema.knowledge.id, input.toKnowledgeId),
          ),
        ),
      );
    if (rows.length !== 2)
      throw new TRPCError({ code: "NOT_FOUND", message: "Knowledge link endpoint not found" });
    const [link] = await ctx.db
      .insert(schema.knowledgeLink)
      .values({
        id: crypto.randomUUID(),
        workspaceId,
        fromKnowledgeId: input.fromKnowledgeId,
        toKnowledgeId: input.toKnowledgeId,
        linkType: input.linkType,
        evidence: input.evidence ?? null,
        provenance: input.provenance,
        createdBy: authenticatedUserId(ctx),
        createdAt: new Date(),
      })
      // Links have no operation ID; the same edge twice is a retry and returns the first.
      .onConflictDoUpdate({
        target: [
          schema.knowledgeLink.workspaceId,
          schema.knowledgeLink.fromKnowledgeId,
          schema.knowledgeLink.toKnowledgeId,
          schema.knowledgeLink.linkType,
        ],
        set: { linkType: input.linkType },
      })
      .returning({ id: schema.knowledgeLink.id });
    return { id: link!.id, ...input };
  }),
});

export type KnowledgeRouter = typeof knowledgeRouter;
