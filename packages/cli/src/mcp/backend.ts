export type SearchMode = "auto" | "keyword";
export type KeywordSearchStrategy = "exact" | "tiered";
export type SolutionScope = "repository" | "workspace";
export type SolutionConfidence = "high" | "medium";
/** Status values used by the protected server procedures. */
export type WireSolutionStatus =
  | "provisional"
  | "verified"
  | "needs_revalidation"
  | "disputed"
  | "superseded"
  | "reverted"
  | "legacy";
/** Local compatibility marker; never sent as a team status. */
export type SolutionStatus = WireSolutionStatus | "legacy_unverified";
export type SolutionVisibility = "local_only" | "workspace";

/**
 * A small, context-bearing trust hint returned by evidence-aware backends.
 * This is intentionally a data shape only; policy decisions remain owned by
 * the hosted API rather than a separate recommendation gateway.
 */
export type ReuseRecommendation = {
  decision: "reuse" | "revalidate" | "avoid";
  reason: string;
  context: {
    status?: WireSolutionStatus;
    incompatible?: boolean;
    outcome?: SolutionUseOutcome;
    episodeId?: string;
    repositoryId?: string | null;
    runtime?: string | null;
    framework?: string | null;
    packageManager?: string | null;
  };
};

/** Low-level compatibility input. It is always stored locally as unverified. */
export type LogSolutionInput = {
  problem: string;
  solution: string;
  tags?: string;
};

export type EvidencePayload = {
  episodeEvidenceIds?: string[];
  episode_evidence_ids?: string[];
  ids?: string[];
  verification?: string;
  summary?: string;
};

export type LearnSolutionInput = {
  problem: string;
  rootCause: string;
  solution: string;
  fix?: string;
  verification: string;
  fingerprints?: string | string[];
  tags: string | string[];
  framework?: string;
  runtime?: string;
  packageManager?: string;
  packageContext?: string;
  dependencyContext?: string;
  package?: string;
  dependency?: string;
  dependencies?: string | string[];
  scope?: SolutionScope;
  repositoryId?: string;
  confidence?: SolutionConfidence;
  episodeEvidenceIds?: string[];
  evidence?: EvidencePayload;
  repoNote?: string;
  /** Remote publication is provisional until the team worker verifies it. */
  status?: Extract<SolutionStatus, "provisional" | "legacy_unverified">;
  visibility?: SolutionVisibility;
  /** Internal local-first hint; never sent to the hosted API. */
  queueRemote?: boolean;
};

export type SearchSolutionsInput = {
  query: string;
  limit: number;
  keywordStrategy?: KeywordSearchStrategy;
  includeLegacy?: boolean;
  scope?: SolutionScope;
  repositoryId?: string;
};

export type VoteSolutionInput = {
  id: string;
  isUpvote: boolean;
};

export type SolutionResult = {
  id: string;
  problem: string;
  /** Structured solution body, retained for compatibility with old search clients. */
  solution: string;
  fix?: string;
  rootCause?: string;
  verification?: string;
  fingerprints?: string[] | string;
  score: number;
  tags: string | null;
  framework?: string | null;
  runtime?: string | null;
  packageManager?: string | null;
  packageContext?: string | null;
  dependencyContext?: string | null;
  scope?: SolutionScope;
  repositoryId?: string | null;
  confidence?: SolutionConfidence;
  status?: SolutionStatus;
  visibility?: SolutionVisibility;
  revision?: number;
  episodeEvidenceIds?: string[];
  whyMatched?: string;
  createdAt?: string;
  updatedAt?: string;
  /** Optional server-provided trust guidance for the current context. */
  reuseRecommendation?: ReuseRecommendation;
};

export type StoredSolution = SolutionResult & {
  tags: string | null;
  rootCause: string;
  fix: string;
  verification: string;
  fingerprints: string[];
  framework: string;
  runtime: string;
  packageManager: string;
  packageContext: string;
  dependencyContext: string;
  scope: SolutionScope;
  repositoryId: string;
  confidence: SolutionConfidence;
  status: SolutionStatus;
  visibility: SolutionVisibility;
  revision: number;
  episodeEvidenceIds: string[];
};

export type BackendLearnResult = {
  id: string;
  status: SolutionStatus;
  queued: boolean;
  warning?: string;
};

export type DismissSolutionInput = {
  solutionId: string;
  episodeId: string;
  reason?: string;
};

export type SolutionUseOutcome = "decisive" | "partial" | "ineffective";

export type RecordSolutionUseInput = {
  solutionId: string;
  episodeId: string;
  outcome: SolutionUseOutcome;
  appliedSummary: string;
  verificationEvidence: string | EvidencePayload;
  verificationLevel?: SolutionConfidence;
};

export type RecordSolutionUseResult = {
  id: string;
  solutionId: string;
  status?: WireSolutionStatus;
  promoted: boolean;
  needsRevalidation: boolean;
  reuseRecommendation?: ReuseRecommendation;
};

export type ReportSolutionConflictInput = {
  solutionId: string;
  episodeId?: string;
  conflictSummary: string;
  evidence: string | EvidencePayload;
};

export type ReportSolutionConflictResult = {
  id: string;
  solutionId: string;
  status: WireSolutionStatus;
  incompatible: boolean;
  quarantined: boolean;
};

export type PendingQueueRecord = {
  id: string;
  operation: "learn" | "dismiss" | "record_use" | "report_conflict";
  solutionId?: string;
  payload: string;
  status: "pending" | "in_flight" | "synced" | "failed";
  attempts: number;
  lastError?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type SyncResult = {
  attempted: number;
  synced: number;
  remaining: number;
  warnings: string[];
};

export type SolutionBackend = {
  /** Compatibility method. Implementations must keep this local-only. */
  log(input: LogSolutionInput): Promise<{ id: string; warning?: string }>;
  learn(input: LearnSolutionInput): Promise<BackendLearnResult>;
  search(input: SearchSolutionsInput): Promise<SolutionResult[]>;
  searchExactKeyword?(input: { query: string; limit: number }): Promise<SolutionResult[]>;
  getSolution(id: string): Promise<StoredSolution>;
  dismissSolution(input: DismissSolutionInput): Promise<void>;
  /** Hosted backends report the API's actual promotion transition. */
  recordSolutionUse(input: RecordSolutionUseInput): Promise<RecordSolutionUseResult | void>;
  /** Hosted backends report the automatic quarantine transition. */
  reportSolutionConflict(
    input: ReportSolutionConflictInput,
  ): Promise<ReportSolutionConflictResult | void>;
  vote(input: VoteSolutionInput): Promise<void>;
  close(): void | Promise<void>;
};
