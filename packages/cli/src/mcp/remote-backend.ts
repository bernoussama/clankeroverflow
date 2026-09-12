import type {
  BackendLearnResult,
  DismissSolutionInput,
  LearnSolutionInput,
  LogSolutionInput,
  RecordSolutionUseInput,
  RecordSolutionUseResult,
  ReuseRecommendation,
  ReportSolutionConflictInput,
  ReportSolutionConflictResult,
  SearchSolutionsInput,
  SolutionBackend,
  SolutionResult,
  StoredSolution,
  VoteSolutionInput,
} from "./backend";
import { createTrpcClient } from "./trpc";
import { sanitizeList, sanitizeStructuredSolution, sanitizeText } from "./sanitize";

/**
 * Hosted procedure contract. The API worker owns verification and promotion;
 * the CLI only publishes provisional entries and append-only evidence.
 */
export class RemoteBackend implements SolutionBackend {
  private trpc: ReturnType<typeof createTrpcClient>;
  private repositoryId: string | undefined;

  constructor(options: {
    serverUrl: string;
    apiKey: string;
    workspaceId?: string;
    installationId?: string;
    installationCredential?: string;
    repositoryId?: string;
  }) {
    this.trpc = createTrpcClient(options);
    this.repositoryId = options.repositoryId;
  }

  close(): void {
    // The hosted backend owns no persistent client-side resources.
  }

  async log(_input: LogSolutionInput): Promise<{ id: string; warning?: string }> {
    throw new Error("log_solution is local-only; use learn_solution for explicit team publication");
  }

  async learn(input: LearnSolutionInput): Promise<BackendLearnResult> {
    const sanitized = sanitizeStructuredSolution(input);
    const result = await this.trpc.solutions.learn.mutate({
      problem: sanitized.problem,
      rootCause: sanitized.rootCause,
      root_cause: sanitized.rootCause,
      solution: sanitized.solution,
      fix: sanitized.fix,
      verification: sanitized.verification,
      fingerprints: sanitized.fingerprints,
      tags: sanitized.tags,
      framework: sanitized.framework || undefined,
      runtime: sanitized.runtime || undefined,
      packageManager: sanitized.packageManager || undefined,
      package: sanitized.packageContext || undefined,
      packageContext: sanitized.packageContext || undefined,
      dependencyContext: sanitized.dependencyContext || undefined,
      dependency: sanitized.dependencyContext || undefined,
      scope: sanitized.scope,
      repositoryId: sanitized.repositoryId || undefined,
      confidence: sanitized.confidence,
      episodeEvidenceIds: sanitized.episodeEvidenceIds,
      evidence: input.evidence,
      status: "provisional",
    });
    if (!result || typeof result.id !== "string" || !result.id.trim()) {
      throw new Error("Remote learn response did not include a solution ID");
    }
    return {
      id: result.id,
      status: result.status ?? "provisional",
      queued: false,
      warning: [result.warning, ...sanitized.warnings].filter(Boolean).join(" ") || undefined,
    };
  }

  async search(input: SearchSolutionsInput): Promise<SolutionResult[]> {
    const result = await this.trpc.solutions.search.query({
      ...input,
      ...(input.repositoryId || this.repositoryId
        ? { repositoryId: input.repositoryId ?? this.repositoryId }
        : {}),
      mode: "keyword",
      keywordStrategy: input.keywordStrategy ?? "tiered",
    });
    return result.map(normalizeRemoteSolution);
  }

  async searchExactKeyword(input: { query: string; limit: number }) {
    const result = await this.trpc.solutions.search.query({
      ...input,
      mode: "keyword",
      keywordStrategy: "exact",
    });
    return result.map(normalizeRemoteSolution);
  }

  async getSolution(id: string): Promise<StoredSolution> {
    const result = await this.trpc.solutions.getById.query({
      id,
      ...(this.repositoryId ? { repositoryId: this.repositoryId } : {}),
    });
    return normalizeRemoteSolution(result) as StoredSolution;
  }

  async dismissSolution(input: DismissSolutionInput): Promise<void> {
    await this.trpc.solutions.dismiss.mutate(sanitizeDismissal(input));
  }

  async recordSolutionUse(input: RecordSolutionUseInput): Promise<RecordSolutionUseResult> {
    const result = await this.trpc.solutions.recordUse.mutate(sanitizeUse(input));
    return normalizeRecordSolutionUseResult(result, input);
  }

  async reportSolutionConflict(
    input: ReportSolutionConflictInput,
  ): Promise<ReportSolutionConflictResult> {
    const result = await this.trpc.solutions.reportConflict.mutate(sanitizeConflict(input));
    return normalizeConflictResult(result, input);
  }

  async vote(input: VoteSolutionInput): Promise<void> {
    await this.trpc.solutions.vote.mutate(input);
  }
}

function normalizeRemoteSolution(value: SolutionResult): SolutionResult {
  const input = value as SolutionResult & Record<string, unknown>;
  const problem = sanitizeText(input.problem, "problem").value;
  const solution = sanitizeText(input.solution, "solution").value;
  const tags = input.tags == null ? null : sanitizeList(input.tags, "tags").values.join(",");
  const fingerprints = sanitizeList(input.fingerprints ?? [], "fingerprints").values;
  const rootCauseValue = input.rootCause ?? input.root_cause;
  const packageManagerValue = input.packageManager ?? input.package_manager;
  const packageContextValue = input.packageContext ?? input.package_context ?? input.packageName;
  const dependencyContextValue = input.dependencyContext ?? input.dependency_context;
  const repositoryIdValue = input.repositoryId ?? input.repository_id ?? input.repository;
  const evidenceIdsValue = input.episodeEvidenceIds ?? input.episode_evidence_ids;
  const optionalValue = (value: unknown, field: string): string | null | undefined =>
    typeof value === "string"
      ? sanitizeText(value, field).value
      : value == null
        ? value
        : undefined;
  const statusValues = new Set([
    "provisional",
    "verified",
    "needs_revalidation",
    "disputed",
    "superseded",
    "reverted",
    "legacy",
    "legacy_unverified",
  ]);
  const status = statusValues.has(String(input.status)) ? input.status : "legacy";
  const scope = input.scope === "repository" ? "repository" : "workspace";
  return {
    ...input,
    id: sanitizeText(input.id, "solution_id").value,
    problem,
    solution,
    fix: input.fix ? sanitizeText(input.fix, "fix").value : solution,
    rootCause: rootCauseValue ? sanitizeText(rootCauseValue, "root_cause").value : undefined,
    verification: input.verification
      ? sanitizeText(input.verification, "verification").value
      : undefined,
    fingerprints,
    tags,
    framework: input.framework ? sanitizeText(input.framework, "framework").value : input.framework,
    runtime: input.runtime ? sanitizeText(input.runtime, "runtime").value : input.runtime,
    packageManager: optionalValue(packageManagerValue, "package_manager"),
    packageContext: optionalValue(packageContextValue, "package_context"),
    dependencyContext: optionalValue(dependencyContextValue, "dependency_context"),
    scope,
    repositoryId: optionalValue(repositoryIdValue, "repository_id"),
    confidence: input.confidence === "high" ? "high" : "medium",
    status,
    visibility: input.visibility === "workspace" ? "workspace" : "local_only",
    episodeEvidenceIds: sanitizeList(evidenceIdsValue ?? [], "episode_evidence_ids").values,
    whyMatched: input.whyMatched ? sanitizeText(input.whyMatched, "why_matched").value : undefined,
  };
}

function sanitizeDismissal(input: DismissSolutionInput): DismissSolutionInput {
  return {
    solutionId: sanitizeText(input.solutionId, "solution_id").value,
    episodeId: sanitizeText(input.episodeId, "episode_id").value,
    reason: sanitizeText(input.reason ?? "", "reason").value,
  };
}

function sanitizeUse(input: RecordSolutionUseInput): RecordSolutionUseInput {
  return {
    solutionId: sanitizeText(input.solutionId, "solution_id").value,
    episodeId: sanitizeText(input.episodeId, "episode_id").value,
    outcome: input.outcome,
    appliedSummary: sanitizeText(input.appliedSummary, "applied_summary").value,
    verificationLevel: input.verificationLevel ?? "medium",
    verificationEvidence:
      typeof input.verificationEvidence === "string"
        ? sanitizeText(input.verificationEvidence, "verification_evidence").value
        : input.verificationEvidence,
  };
}

function sanitizeConflict(input: ReportSolutionConflictInput): ReportSolutionConflictInput {
  return {
    solutionId: sanitizeText(input.solutionId, "solution_id").value,
    episodeId: input.episodeId ? sanitizeText(input.episodeId, "episode_id").value : undefined,
    conflictSummary: sanitizeText(input.conflictSummary, "conflict_summary").value,
    evidence:
      typeof input.evidence === "string"
        ? sanitizeText(input.evidence, "evidence").value
        : input.evidence,
  };
}

function normalizeRecordSolutionUseResult(
  value: unknown,
  input: RecordSolutionUseInput,
): RecordSolutionUseResult {
  if (!value || typeof value !== "object") {
    throw new Error("Remote record-use response was not an object");
  }

  const record = value as Record<string, unknown>;
  const id = sanitizeText(record.id, "use_id").value;
  if (!id) throw new Error("Remote record-use response did not include a use ID");

  const statusValues = new Set([
    "provisional",
    "verified",
    "needs_revalidation",
    "disputed",
    "superseded",
    "reverted",
    "legacy",
  ]);
  const status = statusValues.has(String(record.status))
    ? (record.status as RecordSolutionUseResult["status"])
    : undefined;
  const promoted = record.promoted === true;
  const needsRevalidation = record.needsRevalidation === true;
  const reuseRecommendation = normalizeReuseRecommendation(record.reuseRecommendation, {
    status,
    outcome: input.outcome,
    episodeId: input.episodeId,
    promoted,
    needsRevalidation,
  });

  return {
    id,
    solutionId: sanitizeText(record.solutionId ?? input.solutionId, "solution_id").value,
    status,
    promoted,
    needsRevalidation,
    reuseRecommendation,
  };
}

function normalizeConflictResult(
  value: unknown,
  input: ReportSolutionConflictInput,
): ReportSolutionConflictResult {
  if (!value || typeof value !== "object") {
    throw new Error("Remote conflict response was not an object");
  }
  const record = value as Record<string, unknown>;
  const id = sanitizeText(record.id, "conflict_id").value;
  if (!id) throw new Error("Remote conflict response did not include a conflict ID");
  const status = record.status === "disputed" ? "disputed" : undefined;
  if (!status) throw new Error("Remote conflict response did not quarantine the solution");

  return {
    id,
    solutionId: sanitizeText(record.solutionId ?? input.solutionId, "solution_id").value,
    status,
    incompatible: record.incompatible !== false,
    quarantined: record.quarantined !== false,
  };
}

function normalizeReuseRecommendation(
  value: unknown,
  fallback: {
    status?: RecordSolutionUseResult["status"];
    outcome: RecordSolutionUseInput["outcome"];
    episodeId: string;
    promoted: boolean;
    needsRevalidation: boolean;
  },
): ReuseRecommendation {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const decision =
    record.decision === "reuse" || record.decision === "avoid" || record.decision === "revalidate"
      ? record.decision
      : fallback.promoted
        ? "reuse"
        : fallback.needsRevalidation || fallback.outcome === "ineffective"
          ? "revalidate"
          : "revalidate";
  const reason = sanitizeText(
    typeof record.reason === "string"
      ? record.reason
      : decision === "reuse"
        ? "The hosted API confirmed a verified use suitable for reuse."
        : decision === "avoid"
          ? "The hosted API marked this solution unsafe for reuse."
          : "The hosted API requires more verification before reuse.",
    "reuse_recommendation_reason",
  ).value;
  const rawContext =
    record.context && typeof record.context === "object"
      ? (record.context as Record<string, unknown>)
      : {};
  const contextStatus = [
    "provisional",
    "verified",
    "needs_revalidation",
    "disputed",
    "superseded",
    "reverted",
    "legacy",
  ].includes(String(rawContext.status))
    ? (rawContext.status as RecordSolutionUseResult["status"])
    : fallback.status;
  const contextEpisodeId = sanitizeText(
    typeof rawContext.episodeId === "string" ? rawContext.episodeId : fallback.episodeId,
    "episode_id",
  ).value;

  return {
    decision,
    reason,
    context: {
      status: contextStatus,
      outcome: fallback.outcome,
      episodeId: contextEpisodeId,
    },
  };
}
