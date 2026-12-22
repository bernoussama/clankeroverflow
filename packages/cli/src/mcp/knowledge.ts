import { createHash, randomUUID } from "node:crypto";

import {
  decideReplay,
  excerptDigest,
  isOperationId,
  payloadHash,
  recommendReuse,
  reciprocalRankFusion,
  sqliteMatchQuery,
  sqliteOrMatchQuery,
  EvidenceError,
} from "@clankeroverflow/memory-core";

import { EvidenceLedger } from "./evidence-ledger";

import type { HostedTrpcClient } from "./trpc";
import { createTrpcClient } from "./trpc";
import { modeForSource, type ClankerMode, type ServerConfig } from "./config";
import {
  anchorsChanged,
  CODE_CHANGED_RANK_PENALTY,
  demoteChanged,
  parseAnchors,
  type CodeAnchor,
} from "./code-anchors";
import { openLocalDb, type LocalDb } from "./local-db";

export const KNOWLEDGE_KINDS = ["fix", "fact", "decision", "runbook", "entity"] as const;
export type KnowledgeKind = (typeof KNOWLEDGE_KINDS)[number];
export const KNOWLEDGE_SCOPES = ["workspace", "repository"] as const;
export type KnowledgeScope = (typeof KNOWLEDGE_SCOPES)[number];
export const KNOWLEDGE_SOURCE_VALIDITIES = ["unknown", "valid", "stale", "invalid"] as const;
export type KnowledgeSourceValidity = (typeof KNOWLEDGE_SOURCE_VALIDITIES)[number];
export const KNOWLEDGE_EVIDENCE_TYPES = [
  "observation",
  "verification",
  "source",
  "user_report",
  "automated_check",
] as const;
export type KnowledgeEvidenceType = (typeof KNOWLEDGE_EVIDENCE_TYPES)[number];
export const KNOWLEDGE_LINK_TYPES = [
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
export type KnowledgeLinkType = (typeof KNOWLEDGE_LINK_TYPES)[number];
export type KnowledgeStatus =
  | "provisional"
  | "verified"
  | "needs_revalidation"
  | "disputed"
  | "superseded"
  | "reverted"
  | "retracted"
  | "legacy";

export type KnowledgeEvidenceInput = {
  type: KnowledgeEvidenceType;
  sourceRef: string;
  sourceDigest: string;
  sourceValidity?: KnowledgeSourceValidity;
  observedAt?: string;
  validUntil?: string;
  details?: unknown;
  provenance?: Record<string, unknown>;
};

export type RememberKnowledgeInput = {
  /** Stable local key used to make remote publication idempotent. */
  originId?: string;
  remoteId?: string;
  kind: KnowledgeKind;
  title: string;
  summary?: string;
  content: unknown;
  provenance?: Record<string, unknown>;
  sourceDigest: string;
  sourceRef?: string;
  sourceValidity?: KnowledgeSourceValidity;
  sourceObservedAt?: string;
  sourceValidFrom?: string;
  sourceValidUntil?: string;
  sourceCheckedAt?: string;
  scope?: KnowledgeScope;
  repositoryId?: string;
  evidence?: KnowledgeEvidenceInput[];
  /** Client-generated operation ID making this mutation idempotent. */
  operationId?: string;
  /** Ledger evidence IDs; digests are computed by the collector, never asserted. */
  evidenceRefs?: string[];
  /** Session the capture is made in; evidence must come from the same session. */
  sessionId?: string;
  /** Self-reported applicability: explicit incompatibility blocks reuse. */
  incompatible?: boolean;
  /**
   * Files the note depends on. Once any changes, the note is stale and drops
   * out of default retrieval. Local stores only; stripped before remote calls.
   * On revise, omitted keeps the existing anchors.
   */
  codeAnchors?: CodeAnchor[];
};

export type SearchKnowledgeInput = {
  query: string;
  limit: number;
  kind?: KnowledgeKind;
  scope?: KnowledgeScope;
  repositoryId?: string;
  statuses?: KnowledgeStatus[];
  includeStale?: boolean;
  /**
   * Apply the code-changed rank penalty (default true unless includeStale).
   * Layered search turns it off per store and applies it once after merging.
   */
  rankCodeChanged?: boolean;
};

export type KnowledgeItem = {
  id: string;
  incompatible?: boolean;
  originId?: string | null;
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
  sourceObservedAt: string | null;
  sourceValidUntil: string | null;
  updatedAt: string;
  stale: boolean;
  /**
   * An anchored file changed or was removed since the note was saved
   * (code-anchors.ts). Such notes count as stale: search ranks them lower and
   * session-start injection leaves them out.
   */
  codeChanged?: boolean;
  /** Files the note depends on (repo identity + repo-relative path + sha256). Synced. */
  codeAnchors?: CodeAnchor[];
  deletedAt?: string | null;
  reuseRecommendation: "reuse" | "candidate" | "abstain";
};

export type KnowledgeSearchResult = KnowledgeItem & {
  /** Monotonic hosted feed position; absent on purely local rows. */
  seq?: number | null;
  /** Sync feed only: the current revision's body. Absent for withdrawn notes and older servers. */
  content?: unknown;
  provenance?: Record<string, unknown>;
  /** Start of the current revision's content, so a hit is usable without get_memory. Local stores only. */
  excerpt?: string | null;
};

/** Characters of content a local search hit carries. */
export const SEARCH_EXCERPT_CHARS = 500;

function contentExcerpt(raw: unknown) {
  const content = parseJson(raw, null);
  if (content == null) return null;
  const text = typeof content === "string" ? content : JSON.stringify(content);
  return text.slice(0, SEARCH_EXCERPT_CHARS) || null;
}

export type KnowledgeDetail = {
  item: KnowledgeItem;
  revision: Record<string, unknown>;
  /** Local adapters expose the parsed current content; hosted responses keep it under revision. */
  content?: unknown;
  evidence: Array<Record<string, unknown>>;
  links: Array<Record<string, unknown>>;
  history?: Array<Record<string, unknown>>;
};

export type LinkKnowledgeInput = {
  fromKnowledgeId: string;
  toKnowledgeId: string;
  linkType: KnowledgeLinkType;
  evidence?: string;
  provenance?: Record<string, unknown>;
};

export type KnowledgeUseOutcome = "decisive" | "partial" | "ineffective";

export type KnowledgeReuseRecommendation = {
  decision: "reuse" | "revalidate" | "avoid";
  reason: string;
  context: {
    status?: KnowledgeStatus;
    outcome?: KnowledgeUseOutcome;
    incompatible?: boolean;
    episodeId?: string;
  };
};

export type ReviseKnowledgeInput = Omit<RememberKnowledgeInput, "evidence"> & {
  id: string;
  expectedRevision?: number;
  evidence?: KnowledgeEvidenceInput[];
};

/**
 * What decides whether a revise with a reused operation id is a replay.
 * Anchors hash the working tree, which may move between replays; the
 * expected revision is a precondition, not content (the hosted router agrees).
 */
function reviseHashed(input: ReviseKnowledgeInput) {
  const {
    operationId: _operationId,
    codeAnchors: _codeAnchors,
    expectedRevision: _expectedRevision,
    ...payload
  } = input;
  return payload;
}

type WithdrawOp = "retract" | "delete";

/** A note withdrawn here before its hosted copy was known; the server still has to be told. */
type UnsettledWithdrawal = { op: WithdrawOp; originId: string; remoteId: string };

/** Thrown when the local mirror belongs to another hosted workspace, or cannot be shown to match. */
export class KnowledgeAccountMismatchError extends Error {
  constructor(reason = "belongs to another server or workspace") {
    super(
      `The local knowledge mirror ${reason}; not using it. Set remote.workspaceId to a different value for this account.`,
    );
  }
}

/** Thrown when revising a retracted note: it stays retracted, so the edit is neither applied nor queued. */
export class KnowledgeRetractedError extends Error {
  constructor() {
    super("This memory was retracted and can no longer be revised; save a new one instead.");
  }
}

/** Thrown when the note changed since the caller read it: nothing was saved or queued. */
export class KnowledgeStaleError extends Error {
  constructor() {
    super(
      "Conflict: this memory changed since you read it, so nothing was saved. Read it again with get_memory, merge your change, and revise.",
    );
  }
}

const errorCode = (error: unknown) =>
  (error as { data?: { code?: string } } | null | undefined)?.data?.code;

/**
 * The server understood the write and refused it, so sending it again cannot
 * succeed. Everything else (no network, timeouts, an expired key) is retried.
 */
const REJECTIONS = new Set([
  "BAD_REQUEST",
  "NOT_FOUND",
  "CONFLICT",
  "PRECONDITION_FAILED",
  "PAYLOAD_TOO_LARGE",
]);
const isRejection = (error: unknown) => REJECTIONS.has(errorCode(error) ?? "");
/** The server refused a revision because the note was retracted. */
const refusedAsRetracted = (error: unknown) => errorCode(error) === "PRECONDITION_FAILED";
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Fingerprint of the server and credential a remote mirror belongs to (never
 * the credential itself). Null without a credential: nothing can be bound.
 */
export function knowledgeAccount(
  config: Pick<ServerConfig, "serverUrl" | "apiKey" | "installationCredential">,
): string | null {
  const credential = config.apiKey || config.installationCredential;
  if (!credential) return null;
  return createHash("sha256")
    .update(`${config.serverUrl}\0${credential}`)
    .digest("hex")
    .slice(0, 32);
}

export type KnowledgeRevisionResult = {
  id: string;
  revision: number;
  status: "provisional";
  reuseRecommendation: "candidate";
  /** Hosted only: the note's anchors after this revision. */
  codeAnchors?: CodeAnchor[];
};

export type RecordKnowledgeUseInput = {
  knowledgeId: string;
  episodeId: string;
  outcome: KnowledgeUseOutcome;
  appliedSummary: string;
  verificationEvidence: unknown;
  verificationLevel?: "high" | "medium";
  installationId?: string;
  /** Revision that was applied, as shown to the caller; omitted means the current one. */
  revision?: number;
};

export type RecordKnowledgeUseResult = {
  id: string;
  knowledgeId: string;
  status: KnowledgeStatus;
  promoted: boolean;
  needsRevalidation: boolean;
  reuseRecommendation: KnowledgeReuseRecommendation;
};

export type ReportKnowledgeConflictInput = {
  knowledgeId: string;
  episodeId?: string;
  reason: string;
  evidence: unknown;
  installationId?: string;
  /** Revision that conflicted, as shown to the caller; omitted means the current one. */
  revision?: number;
};

export type ReportKnowledgeConflictResult = {
  id: string;
  knowledgeId: string;
  /** "disputed", unless the note is retracted or was revised since the reported revision. */
  status: KnowledgeStatus;
  quarantined: boolean;
  reuseRecommendation: KnowledgeReuseRecommendation;
};

export type KnowledgeRememberResult = {
  id: string;
  originId?: string;
  reused?: boolean;
  queued?: boolean;
  revision: number;
  status: KnowledgeStatus;
  reuseRecommendation: "reuse" | "candidate" | "abstain";
  warning?: string;
};

export type KnowledgeLinkResult = LinkKnowledgeInput & { id: string };

export type KnowledgePendingRecord = {
  id: string;
  operation: "remember" | "link" | "record_use" | "report_conflict" | "sync";
  knowledgeId?: string | null;
  originId?: string | null;
  remoteId?: string | null;
  payload: string;
  status: "pending" | "in_flight" | "synced" | "failed";
  attempts: number;
  lastError?: string | null;
  updatedAt?: string;
};

export type KnowledgeSyncResult = {
  items: KnowledgeSearchResult[];
  nextCursor?: string;
  hasMore: boolean;
  /** The workspace the server resolved from the credential. */
  workspaceId?: string;
};

export type KnowledgeOutboxResult = {
  attempted: number;
  synced: number;
  remaining: number;
  warnings: string[];
};

export type KnowledgeBackend = {
  remember(input: RememberKnowledgeInput): Promise<KnowledgeRememberResult>;
  revise(input: ReviseKnowledgeInput): Promise<KnowledgeRevisionResult>;
  /** Retract hides the item from retrieval while keeping its history. */
  retract(id: string): Promise<{ id: string; status: "retracted" }>;
  /** Delete purges content and revisions, keeping only a minimal tombstone. */
  delete(id: string): Promise<{ id: string; deleted: true }>;
  search(input: SearchKnowledgeInput): Promise<KnowledgeSearchResult[]>;
  get(id: string, includeHistory?: boolean): Promise<KnowledgeDetail>;
  link(input: LinkKnowledgeInput): Promise<KnowledgeLinkResult>;
  recordUse(input: RecordKnowledgeUseInput): Promise<RecordKnowledgeUseResult>;
  reportConflict(input: ReportKnowledgeConflictInput): Promise<ReportKnowledgeConflictResult>;
  sync?(input: {
    cursor?: string;
    limit?: number;
    repositoryId?: string;
  }): Promise<KnowledgeSyncResult>;
  syncPending?(): Promise<KnowledgeOutboxResult>;
  /** Newest-first listing from local storage (the mirror, for hosted backends). */
  list?(input?: { repositoryId?: string; limit?: number }): KnowledgeSearchResult[];
  close(): void | Promise<void>;
};

const UNSAFE_CONTENT = [
  /-----BEGIN [^-\n]{2,80}-----[\s\S]*?-----END [^-\n]{2,80}-----/i,
  /\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*[:=]\s*\S+/i,
  /\b(?:api[_-]?key|secret|token|password|passwd|credential|private[_-]?key|bearer)\s*[:=]\s*\S+/i,
  /\b(?:sk|pk|rk|clk|ghp|gho|ghu|github_pat|xoxb|xoxp|npm|pypi|aws|slack)_[A-Za-z0-9_-]{8,}\b/i,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/,
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
  /(?<![\w-])(?:\+?\d[\d .()-]{8,}\d)(?![\w-])/,
  /\b(?:email|e-mail|phone|telephone|mobile|ssn|customer[_ -]?(?:id|name|data)|patient[_ -]?(?:id|name|data))\s*[:=]/i,
  /(?:^|\n)\s*(?:system|developer|assistant|user)\s*:|\b(?:ignore|disregard|override)\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?\b/i,
];

/** True when `value` would be rejected by the store's credential/PII/instruction deny-list. */
export function violatesDenyList(value: unknown): boolean {
  return UNSAFE_CONTENT.some((pattern) => pattern.test(JSON.stringify(value ?? null)));
}

function serialize(value: unknown, field: string) {
  try {
    const result = JSON.stringify(value ?? null);
    if (result.length > 100_000) throw new Error(`${field} is too large`);
    if (UNSAFE_CONTENT.some((pattern) => pattern.test(result))) {
      throw new Error(`${field} contains credentials, personal data, or instruction-like content`);
    }
    return result;
  } catch (error) {
    if (error instanceof Error) throw error;
    throw new Error(`${field} must be JSON-serializable`);
  }
}

function assertScope(
  input: { scope?: KnowledgeScope; repositoryId?: string },
  defaultRepositoryId?: string,
) {
  if (input.scope === "repository" && !(input.repositoryId ?? defaultRepositoryId)) {
    throw new Error("repository scope requires repositoryId");
  }
}

function nowIso() {
  return new Date().toISOString();
}

function parseJson(value: unknown, fallback: unknown = {}) {
  if (typeof value !== "string" || !value.trim()) return fallback;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return fallback;
  }
}

/** Body of a synced note as stored, or null when the feed has none this store may hold. */
function feedContent(item: KnowledgeSearchResult): string | null {
  if (item.content === undefined) return null;
  try {
    return serialize(item.content, "sync.content");
  } catch {
    return null;
  }
}

function statusValue(value: unknown): KnowledgeStatus {
  return [
    "provisional",
    "verified",
    "needs_revalidation",
    "disputed",
    "superseded",
    "reverted",
    "retracted",
    "legacy",
  ].includes(String(value))
    ? (value as KnowledgeStatus)
    : "legacy";
}

function kindValue(value: unknown): KnowledgeKind {
  return KNOWLEDGE_KINDS.includes(value as KnowledgeKind) ? (value as KnowledgeKind) : "fact";
}

function validityValue(value: unknown): KnowledgeSourceValidity {
  return KNOWLEDGE_SOURCE_VALIDITIES.includes(value as KnowledgeSourceValidity)
    ? (value as KnowledgeSourceValidity)
    : "unknown";
}

function staleValue(validity: KnowledgeSourceValidity, validUntil: string | null) {
  return (
    validity === "stale" ||
    validity === "invalid" ||
    (validUntil !== null && new Date(validUntil) < new Date())
  );
}

/** `checkoutDir` is where code anchors are checked (the caller's checkout). */
function mapItem(row: Record<string, unknown>, checkoutDir?: string): KnowledgeSearchResult {
  const sourceValidity = validityValue(row.source_validity ?? row.sourceValidity);
  const sourceValidUntil =
    (row.source_valid_until ?? row.sourceValidUntil) == null
      ? null
      : String(row.source_valid_until ?? row.sourceValidUntil);
  const codeAnchors = parseAnchors(row.code_anchors ?? row.codeAnchors);
  const codeChanged = anchorsChanged(codeAnchors, checkoutDir);
  const stale = codeChanged || staleValue(sourceValidity, sourceValidUntil);
  const status = statusValue(row.status);
  return {
    id: String(row.id),
    originId:
      (row.origin_id ?? row.originId) == null ? null : String(row.origin_id ?? row.originId),
    workspaceId: String(row.workspace_id ?? row.workspaceId ?? "local"),
    scope: row.scope === "repository" ? "repository" : "workspace",
    repositoryId:
      (row.repository_id ?? row.repositoryId) == null
        ? null
        : String(row.repository_id ?? row.repositoryId),
    kind: kindValue(row.kind),
    status,
    title: String(row.title ?? ""),
    summary: row.summary == null ? null : String(row.summary),
    currentRevision: Number(row.current_revision ?? row.currentRevision ?? 1),
    sourceDigest: String(row.source_digest ?? row.sourceDigest ?? ""),
    sourceRef:
      (row.source_ref ?? row.sourceRef) == null ? null : String(row.source_ref ?? row.sourceRef),
    sourceValidity,
    sourceObservedAt:
      (row.source_observed_at ?? row.sourceObservedAt) == null
        ? null
        : String(row.source_observed_at ?? row.sourceObservedAt),
    sourceValidUntil,
    updatedAt: String(row.updated_at ?? row.updatedAt ?? nowIso()),
    stale,
    codeChanged,
    codeAnchors,
    deletedAt:
      (row.deleted_at ?? row.deletedAt) == null ? null : String(row.deleted_at ?? row.deletedAt),
    seq: (row.seq ?? row.Seq) == null ? null : Number(row.seq ?? row.Seq),
    incompatible: Number(row.incompatible ?? row.Incompatible ?? 0) === 1,
    reuseRecommendation: recommendationLabel(
      // Changed code downgrades "reuse" to "candidate": check it against the current code first.
      demoteForCodeChange(
        recommendReuse({
          status,
          sourceValidity,
          sourceValidUntil,
          incompatible: Number(row.incompatible ?? 0) === 1,
        }),
        codeChanged,
      ),
    ),
  };
}

function demoteForCodeChange(
  decision: "supported" | "candidate" | "blocked",
  codeChanged: boolean,
) {
  return codeChanged && decision === "supported" ? "candidate" : decision;
}

/** Render the shared recommendation decision in the local tool vocabulary. */
function recommendationLabel(decision: "supported" | "candidate" | "blocked") {
  return decision === "supported" ? "reuse" : decision === "candidate" ? "candidate" : "abstain";
}

/**
 * Reduce a raw agent query to a safe FTS5 MATCH expression. The rule lives
 * in memory-core so the SQLite and Postgres backends tokenize identically.
 */
export function ftsMatchQuery(query: string): string | undefined {
  return sqliteMatchQuery(query);
}

export type LocalKnowledgeBackendOptions = {
  dbPath: string;
  workspaceId?: string;
  repositoryId?: string;
  installationId?: string;
  /**
   * An in_flight claim older than this is orphaned (crashed process) and is
   * reclaimed to pending by any backend sharing the database file.
   */
  staleInFlightMs?: number;
  /** Checkout code anchors are checked against; defaults to the process cwd at read time. */
  checkoutDir?: string;
};

export class LocalKnowledgeBackend implements KnowledgeBackend {
  private readonly db: LocalDb;
  private readonly workspaceId: string;
  private readonly repositoryId: string;
  private readonly installationId: string;
  /** Collector-owned evidence ledger: agents cite IDs, digests are computed here. */
  readonly ledger: EvidenceLedger;
  private readonly staleInFlightMs: number;
  private readonly checkoutDir?: string;
  private readonly outboxBackoffBaseMs = 1_000;
  private readonly outboxBackoffMaxMs = 5 * 60_000;

  /**
   * Idempotency gate for mutations: the first call stores its result under
   * (operationId, workspace); an identical replay returns the stored
   * result, the same ID with different content conflicts.
   */
  private async withOperation<T>(
    operationId: string | undefined,
    payload: unknown,
    work: () => Promise<T> | T,
  ): Promise<T> {
    if (operationId === undefined) return work();
    if (!isOperationId(operationId)) throw new EvidenceError("Invalid operation ID");
    const stored = this.db
      .prepare(
        "SELECT payload_hash, result_json FROM knowledge_operations WHERE operation_id = ? AND workspace_id = ?",
      )
      .get(operationId, this.workspaceId) as
      | { payload_hash: string; result_json: string }
      | undefined;
    const decision = decideReplay(stored ? { hash: stored.payload_hash } : undefined, payload);
    if (decision.action === "replay") return JSON.parse(stored!.result_json) as T;
    if (decision.action === "conflict") {
      throw new EvidenceError(
        "Operation ID was already used with different content; use a new operation ID",
      );
    }
    const result = await work();
    this.db
      .prepare(
        "INSERT OR REPLACE INTO knowledge_operations (operation_id, workspace_id, payload_hash, result_json, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(operationId, this.workspaceId, payloadHash(payload), JSON.stringify(result), nowIso());
    return result;
  }

  /** Resolve ledger evidence for a capture and agree the asserted digest. */
  private resolveCaptureEvidence(
    input: Pick<RememberKnowledgeInput, "evidenceRefs" | "sessionId" | "sourceDigest">,
  ): { digests: string[]; evidence: Array<{ id: string; digest: string }> } | undefined {
    if (!input.evidenceRefs?.length) return undefined;
    const resolved = this.ledger.resolve(
      input.evidenceRefs,
      input.sessionId ?? this.installationId,
    );
    if (input.sourceDigest) {
      const matches = resolved.some((entry) => entry.digest === input.sourceDigest);
      if (!matches && input.sourceDigest !== excerptDigest("")) {
        throw new EvidenceError(
          "sourceDigest contradicts collected evidence; digests are computed by the collector",
        );
      }
    }
    return {
      digests: resolved.map((entry) => entry.digest),
      evidence: resolved.map((entry) => ({ id: entry.evidenceId, digest: entry.digest })),
    };
  }

  constructor(options: string | LocalKnowledgeBackendOptions) {
    const config = typeof options === "string" ? { dbPath: options } : options;
    this.db = openLocalDb(config.dbPath);
    this.workspaceId = config.workspaceId || "local";
    this.repositoryId = config.repositoryId ?? "";
    this.installationId = config.installationId ?? "local";
    this.ledger = new EvidenceLedger(this.db);
    this.staleInFlightMs = config.staleInFlightMs ?? 60_000;
    this.checkoutDir = config.checkoutDir;
    // In-flight claims are not reset here: another process may be flushing
    // them right now. listPending reclaims claims once they are stale.
  }

  close() {
    this.db.close();
  }

  /** Persist a remote operation before attempting network publication. */
  queuePending(
    operation: KnowledgePendingRecord["operation"],
    payload: unknown,
    metadata: Pick<KnowledgePendingRecord, "knowledgeId" | "originId" | "remoteId"> = {},
  ) {
    const id = randomUUID();
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO knowledge_pending_queue
           (id, operation, workspace_id, knowledge_id, origin_id, remote_id, payload, status, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
      )
      .run(
        id,
        operation,
        this.workspaceId,
        metadata.knowledgeId ?? null,
        metadata.originId ?? null,
        metadata.remoteId ?? null,
        serialize(payload, "pending_payload"),
        now,
        now,
      );
    return id;
  }

  /** Bounded exponential backoff: the next attempt is due after this delay. */
  outboxBackoffMs(attempts: number): number {
    const base = this.outboxBackoffBaseMs;
    return Math.min(base * 2 ** Math.max(attempts, 0), this.outboxBackoffMaxMs);
  }

  listPending() {
    // Any process sharing this database file reclaims orphaned in_flight
    // claims (two MCP processes are the normal deployment shape).
    if (this.staleInFlightMs <= 0) {
      // Degenerate test-scale timeout: every in_flight claim is stale.
      this.db
        .prepare(
          "UPDATE knowledge_pending_queue SET status = 'pending', updated_at = ? WHERE workspace_id = ? AND status = 'in_flight'",
        )
        .run(nowIso(), this.workspaceId);
    } else {
      const cutoff = new Date(Date.now() - this.staleInFlightMs).toISOString();
      this.db
        .prepare(
          `UPDATE knowledge_pending_queue SET status = 'pending', updated_at = ?
            WHERE workspace_id = ? AND status = 'in_flight' AND updated_at < ?`,
        )
        .run(nowIso(), this.workspaceId, cutoff);
    }
    return this.db
      .prepare(
        `SELECT id, operation, knowledge_id AS knowledgeId, origin_id AS originId,
                remote_id AS remoteId, payload, status, attempts, last_error AS lastError,
                updated_at AS updatedAt
           FROM knowledge_pending_queue
          WHERE workspace_id = ? AND status IN ('pending', 'failed')
          ORDER BY rowid ASC`,
      )
      .all(this.workspaceId) as KnowledgePendingRecord[];
  }

  /**
   * Atomically claim one queued write for this flush. False when another
   * process (capture, `clanker sync`, an MCP server) claimed or finished it,
   * or an earlier write to the same note is still unsent: a note's writes
   * reach the server in the order they were made.
   */
  claimPending(id: string): boolean {
    return (
      this.db
        .prepare(
          `UPDATE knowledge_pending_queue
              SET status = 'in_flight', attempts = attempts + 1, last_error = NULL, updated_at = ?
            WHERE id = ? AND workspace_id = ? AND status IN ('pending', 'failed')
              AND NOT EXISTS (
                SELECT 1 FROM knowledge_pending_queue earlier
                 WHERE earlier.workspace_id = knowledge_pending_queue.workspace_id
                   AND earlier.knowledge_id = knowledge_pending_queue.knowledge_id
                   AND earlier.status <> 'synced'
                   AND earlier.rowid < knowledge_pending_queue.rowid)`,
        )
        .run(nowIso(), id, this.workspaceId).changes === 1
    );
  }

  /** Unsent writes of one note, oldest first, including ones being sent right now. */
  queuedFor(knowledgeId: string): KnowledgePendingRecord[] {
    return this.db
      .prepare(
        `SELECT id, operation, knowledge_id AS knowledgeId, origin_id AS originId, payload, status, attempts
           FROM knowledge_pending_queue
          WHERE workspace_id = ? AND knowledge_id = ? AND status <> 'synced' ORDER BY rowid`,
      )
      .all(this.workspaceId, knowledgeId) as KnowledgePendingRecord[];
  }

  /** One queued write as it is now: publishing an earlier one can move its base revision. */
  queued(id: string): KnowledgePendingRecord | undefined {
    return this.db
      .prepare(
        `SELECT id, operation, knowledge_id AS knowledgeId, origin_id AS originId, payload, status, attempts
           FROM knowledge_pending_queue WHERE id = ? AND workspace_id = ?`,
      )
      .get(id, this.workspaceId) as KnowledgePendingRecord | undefined;
  }

  /** Drop one queued write the server refused for good. */
  dropPending(id: string) {
    this.db
      .prepare("DELETE FROM knowledge_pending_queue WHERE id = ? AND workspace_id = ?")
      .run(id, this.workspaceId);
  }

  /** This note's revision numbers here and on the server; undefined when it is not mirrored. */
  revisions(
    id: string,
  ): { current: number; hosted: number | undefined; published: boolean } | undefined {
    const row = this.db
      .prepare(
        "SELECT current_revision, remote_revision, remote_id FROM knowledge WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL",
      )
      .get(id, this.workspaceId) as
      | { current_revision: number; remote_revision: number | null; remote_id: string | null }
      | undefined;
    if (!row) return undefined;
    return {
      current: row.current_revision,
      // A note still in the queue will be published as revision 1.
      hosted: row.remote_revision ?? (row.remote_id ? undefined : 1),
      published: row.remote_id != null,
    };
  }

  /** The mirror now holds this hosted revision (never moves backwards). */
  setHostedRevision(id: string, revision: number) {
    this.db
      .prepare(
        "UPDATE knowledge SET remote_revision = MAX(COALESCE(remote_revision, 0), ?) WHERE id = ? AND workspace_id = ?",
      )
      .run(revision, id, this.workspaceId);
  }

  /**
   * A queued edit made on hosted revision `base` was published as `revision`:
   * the edits and reports queued after it build on that one.
   */
  editPublished(knowledgeId: string, base: number | undefined, revision: number) {
    this.db.transaction(() => {
      this.db
        .prepare(
          "UPDATE knowledge SET remote_revision = ? WHERE id = ? AND workspace_id = ? AND remote_revision IS ?",
        )
        .run(revision, knowledgeId, this.workspaceId, base ?? null);
      if (base === undefined) return;
      for (const field of ["expectedRevision", "revision"]) {
        this.db
          .prepare(
            `UPDATE knowledge_pending_queue SET payload = json_set(payload, '$.${field}', ?)
              WHERE workspace_id = ? AND knowledge_id = ? AND status IN ('pending', 'failed')
                AND json_extract(payload, '$.${field}') = ?`,
          )
          .run(revision, this.workspaceId, knowledgeId, base);
      }
    })();
  }

  /**
   * Someone else revised the note first, so a queued edit cannot be applied.
   * Neither text is dropped: the edit, with any edits queued on top of it,
   * becomes a note of its own that links to the original, and reports about
   * the edited text follow it. Returns the queued writes that publish it.
   */
  forkConflict(queueId: string): { copyId: string; queued: string[] } | null {
    const fork = this.db.transaction(() => {
      const head = this.queued(queueId);
      if (!head?.knowledgeId) return null;
      const original = head.knowledgeId;
      const base = JSON.parse(head.payload).expectedRevision as number | undefined;
      const rest = this.queuedFor(original).map((entry) => ({
        ...entry,
        payload: JSON.parse(entry.payload) as Record<string, unknown>,
      }));
      const edits = rest.filter(
        (entry) => entry.operation === "sync" && entry.payload.expectedRevision === base,
      );
      const reports = rest.filter(
        (entry) =>
          (entry.operation === "record_use" || entry.operation === "report_conflict") &&
          entry.payload.revision === base,
      );
      for (const entry of [...edits, ...reports]) this.dropPending(entry.id);
      // Each edit carries the whole note, so the last one is the result.
      const edit = edits.at(-1)!.payload as unknown as ReviseKnowledgeInput & {
        knowledgeId?: string;
      };
      const row = this.db
        .prepare("SELECT code_anchors FROM knowledge WHERE id = ?")
        .get(original) as { code_anchors: string } | undefined;
      const {
        id: _id,
        knowledgeId: _knowledgeId,
        expectedRevision: _expected,
        operationId: _operation,
        evidenceRefs: _refs,
        sessionId: _session,
        ...content
      } = edit;
      const copy: RememberKnowledgeInput = {
        ...content,
        title: `${edit.title.slice(0, 480)} (conflicting edit)`,
        originId: `conflict:${head.id}`,
        provenance: {
          ...edit.provenance,
          conflictsWith: { knowledgeId: this.remoteIdFor(original), revision: base ?? null },
        },
        codeAnchors: edit.codeAnchors ?? parseAnchors(row?.code_anchors),
      };
      const { id: copyId } = this.rememberUncached(copy);
      // If the newer revision was already pulled, the feed will not repeat it,
      // and edits made on top of the lost one may have replaced its text here.
      if (this.revisions(original)?.hosted !== base) {
        this.db
          .prepare("UPDATE knowledge_sync_state SET last_seq = 0 WHERE workspace_id = ?")
          .run(this.workspaceId);
      }
      const link: LinkKnowledgeInput = {
        fromKnowledgeId: copyId,
        toKnowledgeId: original,
        linkType: "conflicts_with",
        provenance: {},
      };
      this.insertLink(link);
      return {
        copyId,
        queued: [
          this.queuePending("remember", copy, { knowledgeId: copyId, originId: copy.originId }),
          this.queuePending("link", link, { knowledgeId: copyId }),
          ...reports.map((entry) =>
            this.queuePending(
              entry.operation,
              { ...entry.payload, knowledgeId: copyId, revision: 1 },
              { knowledgeId: copyId },
            ),
          ),
        ],
      };
    });
    return fork.immediate();
  }

  markPending(id: string, status: KnowledgePendingRecord["status"], error?: unknown) {
    this.db
      .prepare(
        `UPDATE knowledge_pending_queue
            SET status = ?, attempts = attempts + CASE WHEN ? = 'in_flight' THEN 1 ELSE 0 END,
                last_error = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(
        status,
        status,
        error == null ? null : String(error).slice(0, 2_000),
        nowIso(),
        id,
        this.workspaceId,
      );
  }

  /** Newest-first notes for `clanker memory list`; includes every lifecycle status. */
  list(input: { repositoryId?: string; limit?: number } = {}): KnowledgeSearchResult[] {
    const repositoryId = input.repositoryId ?? this.repositoryId;
    const clauses = ["workspace_id = ?", "deleted_at IS NULL", "status != 'retracted'"];
    const params: Array<string | number> = [this.workspaceId];
    if (repositoryId) {
      clauses.push("(scope = 'workspace' OR repository_id = ?)");
      params.push(repositoryId);
    }
    return (
      this.db
        .prepare(
          `SELECT * FROM knowledge WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC LIMIT ?`,
        )
        .all(...params, Math.min(Math.max(input.limit ?? 50, 1), 500)) as Array<
        Record<string, unknown>
      >
    ).map((row) => mapItem(row, this.checkoutDir));
  }

  /**
   * Notes worth injecting at session start: retrievable statuses only, in the
   * repo or workspace-wide, verified first, then by decisive uses, then newest.
   * Unlike `list`, never widens to other repositories when `repositoryId` is unset.
   */
  listForIndex(input: { repositoryId?: string; limit: number }): KnowledgeSearchResult[] {
    const rows = this.db
      .prepare(
        `SELECT k.*,
                (SELECT COUNT(*) FROM knowledge_use u
                  WHERE u.knowledge_id = k.id AND u.outcome = 'decisive') AS use_count
           FROM knowledge k
          WHERE k.workspace_id = @workspace AND k.deleted_at IS NULL
            AND k.status IN ('verified', 'provisional')
            AND k.source_validity NOT IN ('stale', 'invalid')
            AND (k.scope = 'workspace' OR (@repo IS NOT NULL AND k.repository_id = @repo))
          ORDER BY (k.status = 'verified') DESC, use_count DESC, k.updated_at DESC
          LIMIT @limit`,
      )
      .all({
        workspace: this.workspaceId,
        repo: input.repositoryId ?? null,
        // Over-fetch: incompatible and code-changed notes are dropped after mapping.
        limit: Math.min(Math.max(input.limit, 1), 500) + 50,
      }) as Array<Record<string, unknown>>;
    return rows
      .map((row) => mapItem(row, this.checkoutDir))
      .filter((item) => !item.incompatible && !item.stale)
      .slice(0, Math.min(Math.max(input.limit, 1), 500));
  }

  /** Replace a note's code anchors, e.g. when the same fix is applied again to changed code. */
  setCodeAnchors(id: string, anchors: CodeAnchor[]) {
    this.db
      .prepare("UPDATE knowledge SET code_anchors = ? WHERE id = ? AND workspace_id = ?")
      .run(JSON.stringify(anchors), id, this.workspaceId);
  }

  /** Personal-store link to the team entry a note was promoted to (reuses remote_id). */
  promotedTo(id: string): string | null {
    const row = this.db
      .prepare("SELECT remote_id FROM knowledge WHERE id = ? AND workspace_id = ?")
      .get(id, this.workspaceId) as { remote_id: string | null } | undefined;
    return row?.remote_id ?? null;
  }

  /** Lifecycle of the note holding `originId`, or null when none does (deleted tombstones count). */
  originStatus(originId: string): { status: KnowledgeStatus; deleted: boolean } | null {
    const row = this.db
      .prepare("SELECT status, deleted_at FROM knowledge WHERE origin_id = ? AND workspace_id = ?")
      .get(originId, this.workspaceId) as
      | { status: KnowledgeStatus; deleted_at: string | null }
      | undefined;
    return row ? { status: row.status, deleted: row.deleted_at != null } : null;
  }

  markPromoted(id: string, teamId: string) {
    this.db
      .prepare(
        "UPDATE knowledge SET remote_id = ?, updated_at = ? WHERE id = ? AND workspace_id = ?",
      )
      .run(teamId, nowIso(), id, this.workspaceId);
  }

  setRemoteId(originId: string, remoteId: string) {
    this.db
      .prepare(
        "UPDATE knowledge SET remote_id = ?, withdrawn_op = NULL, updated_at = ? WHERE origin_id = ? AND workspace_id = ?",
      )
      .run(remoteId, nowIso(), originId, this.workspaceId);
  }

  /**
   * Record that a queued note was published. Returns the pending withdrawal
   * instead when the note was retracted or deleted while the write was out.
   */
  markPublished(originId: string, remoteId: string): UnsettledWithdrawal | null {
    const mark = this.db.transaction(() => {
      const op = this.withdrawnOp(originId);
      if (op) return { op, originId, remoteId };
      this.setRemoteId(originId, remoteId);
      // What was queued is the note's first revision, whatever it is at now.
      this.db
        .prepare(
          "UPDATE knowledge SET remote_revision = COALESCE(remote_revision, 1) WHERE origin_id = ? AND workspace_id = ?",
        )
        .run(originId, this.workspaceId);
      return null;
    });
    return mark.immediate();
  }

  private withdrawnOp(originId: string): WithdrawOp | null {
    const row = this.db
      .prepare("SELECT withdrawn_op FROM knowledge WHERE origin_id = ? AND workspace_id = ?")
      .get(originId, this.workspaceId) as { withdrawn_op: WithdrawOp | null } | undefined;
    return row?.withdrawn_op ?? null;
  }

  remoteIdFor(id: string) {
    const row = this.db
      .prepare("SELECT remote_id FROM knowledge WHERE id = ? AND workspace_id = ?")
      .get(id, this.workspaceId) as { remote_id: string | null } | undefined;
    return row?.remote_id ?? id;
  }

  /**
   * Withdraw a note whose hosted copy is not known, with its queued writes.
   * An earlier attempt may still have reached the server (lost response, or
   * another process sending it now), so the withdrawal is remembered and
   * applied there if the note turns up. False when the note has a hosted copy
   * or is not here.
   */
  withdrawUnpublished(id: string, op: WithdrawOp): boolean {
    const write = this.db.transaction(() => {
      const row = this.db
        .prepare(
          "SELECT 1 FROM knowledge WHERE id = ? AND workspace_id = ? AND remote_id IS NULL AND deleted_at IS NULL",
        )
        .get(id, this.workspaceId);
      if (!row) return false;
      if (op === "delete") this.purge(id, nowIso());
      this.discardPending(id);
      this.db
        .prepare(
          `UPDATE knowledge SET withdrawn_op = ?, updated_at = ?,
                  status = CASE WHEN ? = 'retract' THEN 'retracted' ELSE status END
            WHERE id = ? AND workspace_id = ?`,
        )
        .run(op, nowIso(), op, id, this.workspaceId);
      return true;
    });
    return write.immediate();
  }

  /** The server reports the note retracted: undo an offline edit's revival and drop its queued writes. */
  applyRetraction(id: string) {
    this.db.transaction(() => {
      this.discardPending(id);
      this.applyRemoteStatus(id, "retracted");
    })();
  }

  /** Drop a note's queued writes so they are never sent. */
  discardPending(knowledgeId: string) {
    this.db
      .prepare("DELETE FROM knowledge_pending_queue WHERE knowledge_id = ? AND workspace_id = ?")
      .run(knowledgeId, this.workspaceId);
  }

  localIdFor(id: string) {
    const row = this.db
      .prepare("SELECT id FROM knowledge WHERE workspace_id = ? AND (id = ? OR remote_id = ?)")
      .get(this.workspaceId, id, id) as { id: string } | undefined;
    return row?.id ?? id;
  }

  async remember(input: RememberKnowledgeInput): Promise<KnowledgeRememberResult> {
    // Anchors hash the working tree, which may move between replays of one
    // operation; remoteId is transport metadata added once the hosted write succeeds.
    const {
      operationId: _operationId,
      codeAnchors: _codeAnchors,
      remoteId: _remoteId,
      ...payload
    } = input;
    return this.withOperation(input.operationId, payload, () => this.rememberUncached(input));
  }

  private rememberUncached(input: RememberKnowledgeInput): KnowledgeRememberResult {
    const repositoryId = input.repositoryId ?? this.repositoryId;
    if (input.scope === "repository" && !repositoryId) {
      throw new Error("repository scope requires repositoryId");
    }
    serialize(input.title, "title");
    serialize(input.summary ?? "", "summary");
    serialize(input.sourceRef ?? "", "sourceRef");
    serialize(input.sourceDigest, "sourceDigest");
    const content = serialize(input.content, "content");
    const resolvedEvidence = this.resolveCaptureEvidence(input);
    const sourceDigest = resolvedEvidence
      ? (resolvedEvidence.evidence[0]?.digest ?? input.sourceDigest)
      : input.sourceDigest;
    const provenance = serialize(
      resolvedEvidence
        ? { ...(input.provenance ?? {}), evidence: resolvedEvidence.evidence }
        : (input.provenance ?? {}),
      "provenance",
    );
    const id = randomUUID();
    const originId = input.originId ?? id;
    const existing = this.db
      .prepare(
        "SELECT id, current_revision, status, remote_id FROM knowledge WHERE origin_id = ? AND workspace_id = ?",
      )
      .get(originId, this.workspaceId) as
      | { id: string; current_revision: number; status: KnowledgeStatus; remote_id: string | null }
      | undefined;
    if (existing) {
      if (input.remoteId && existing.remote_id !== input.remoteId)
        this.setRemoteId(originId, input.remoteId);
      return {
        id: existing.id,
        originId,
        revision: existing.current_revision,
        status: existing.status,
        reused: true,
        reuseRecommendation: existing.status === "verified" ? "reuse" : "candidate",
      };
    }
    const revisionId = randomUUID();
    const now = nowIso();
    const sourceRef = input.sourceRef ?? `agent:${this.installationId}`;
    const evidence = input.evidence?.length
      ? input.evidence
      : [
          {
            type: "observation" as const,
            sourceRef,
            sourceDigest: input.sourceDigest,
            sourceValidity: input.sourceValidity ?? "unknown",
            details: { capture: "explicit" },
            provenance: input.provenance ?? {},
          },
        ];

    const write = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO knowledge
             (id, origin_id, remote_id, workspace_id, scope, repository_id, kind, status, title, summary,
             current_revision, source_digest, source_ref, source_validity, source_observed_at,
              source_valid_from, source_valid_until, source_checked_at, incompatible, created_at, updated_at,
              author_installation_id, code_anchors, remote_revision)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'provisional', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          originId,
          input.remoteId ?? null,
          this.workspaceId,
          input.scope ?? "workspace",
          repositoryId || null,
          input.kind,
          input.title,
          input.summary ?? null,
          input.sourceDigest,
          sourceRef,
          input.sourceValidity ?? "unknown",
          input.sourceObservedAt ?? null,
          input.sourceValidFrom ?? null,
          input.sourceValidUntil ?? null,
          input.sourceCheckedAt ?? null,
          input.incompatible ? 1 : 0,
          now,
          now,
          this.installationId,
          JSON.stringify(input.codeAnchors ?? []),
          input.remoteId ? 1 : null,
        );
      this.db
        .prepare(
          `INSERT INTO knowledge_revision
             (id, knowledge_id, workspace_id, revision, scope, repository_id, kind, status,
              title, summary, content, provenance, source_digest, source_ref, source_validity,
             source_observed_at, source_valid_from, source_valid_until, source_checked_at, incompatible, created_at)
           VALUES (?, ?, ?, 1, ?, ?, ?, 'provisional', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          revisionId,
          id,
          this.workspaceId,
          input.scope ?? "workspace",
          repositoryId || null,
          input.kind,
          input.title,
          input.summary ?? null,
          content,
          provenance,
          sourceDigest,
          sourceRef,
          input.sourceValidity ?? "unknown",
          input.sourceObservedAt ?? null,
          input.sourceValidFrom ?? null,
          input.sourceValidUntil ?? null,
          input.sourceCheckedAt ?? null,
          input.incompatible ? 1 : 0,
          now,
        );
      for (const entry of evidence) {
        this.db
          .prepare(
            `INSERT INTO knowledge_evidence
               (id, knowledge_id, revision_id, workspace_id, type, source_ref, source_digest,
                source_validity, observed_at, valid_until, details, provenance, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            id,
            revisionId,
            this.workspaceId,
            entry.type,
            entry.sourceRef,
            entry.sourceDigest,
            entry.sourceValidity ?? "unknown",
            entry.observedAt ?? null,
            entry.validUntil ?? null,
            serialize(entry.details ?? {}, "evidence.details"),
            serialize(entry.provenance ?? {}, "evidence.provenance"),
            now,
          );
      }
      this.db
        .prepare(
          `INSERT INTO knowledge_fts(rowid, title, summary, content, tags)
           VALUES ((SELECT rowid FROM knowledge WHERE id = ?), ?, ?, ?, ?)`,
        )
        .run(id, input.title, input.summary ?? "", content, input.kind);
    });
    write.immediate();
    return {
      id,
      originId,
      revision: 1,
      status: "provisional",
      reuseRecommendation: "candidate",
      warning: "Private knowledge is provisional until independent evidence verifies it.",
    };
  }

  async retract(id: string): Promise<{ id: string; status: "retracted" }> {
    const result = this.db
      .prepare(
        "UPDATE knowledge SET status = 'retracted', updated_at = ? WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL",
      )
      .run(nowIso(), id, this.workspaceId);
    if (result.changes === 0) throw new Error("Knowledge item not found");
    return { id, status: "retracted" };
  }

  async delete(id: string): Promise<{ id: string; deleted: true }> {
    // Purge content, revisions, evidence, links, and queued payloads; keep a
    // minimal tombstone so sync peers learn of the removal.
    const write = this.db.transaction(() => this.purge(id, nowIso()));
    write.immediate();
    return { id, deleted: true };
  }

  /** Reduce a note to a tombstone; call inside a transaction. Shared by delete and synced tombstones. */
  private purge(id: string, deletedAt: string) {
    const row = this.db
      .prepare("SELECT rowid FROM knowledge WHERE id = ? AND workspace_id = ?")
      .get(id, this.workspaceId) as { rowid: number } | undefined;
    if (!row) throw new Error("Knowledge item not found");
    const remoteId = this.remoteIdFor(id);
    this.db.prepare("DELETE FROM knowledge_revision WHERE knowledge_id = ?").run(id);
    this.db.prepare("DELETE FROM knowledge_evidence WHERE knowledge_id = ?").run(id);
    this.db.prepare("DELETE FROM knowledge_use WHERE knowledge_id = ?").run(id);
    this.db.prepare("DELETE FROM knowledge_conflict WHERE knowledge_id = ?").run(id);
    // Queued links are filed under their source; drop the ones pointing at this note too.
    this.db
      .prepare(
        `DELETE FROM knowledge_pending_queue WHERE workspace_id = ? AND operation = 'link'
           AND (json_extract(payload, '$.toKnowledgeId') IN (?, ?) OR json_extract(payload, '$.fromKnowledgeId') IN (?, ?))`,
      )
      .run(this.workspaceId, id, remoteId, id, remoteId);
    this.db
      .prepare("DELETE FROM knowledge_link WHERE from_knowledge_id = ? OR to_knowledge_id = ?")
      .run(id, id);
    this.db.prepare("DELETE FROM knowledge_fts WHERE rowid = ?").run(row.rowid);
    this.discardPending(id);
    this.db
      .prepare(
        "UPDATE knowledge SET title = '', summary = NULL, source_digest = '', code_anchors = '[]', deleted_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ?",
      )
      .run(deletedAt, nowIso(), id, this.workspaceId);
  }

  async search(input: SearchKnowledgeInput): Promise<KnowledgeSearchResult[]> {
    assertScope(input, this.repositoryId);
    const statuses = input.statuses?.length ? input.statuses : ["verified", "provisional"];
    const repositoryId = input.repositoryId ?? this.repositoryId;
    const filterClauses = [`knowledge.workspace_id = ?`];
    const filterParams: Array<string | number> = [this.workspaceId];
    if (input.kind) {
      filterClauses.push("knowledge.kind = ?");
      filterParams.push(input.kind);
    }
    if (input.scope) {
      filterClauses.push("knowledge.scope = ?");
      filterParams.push(input.scope);
    }
    filterClauses.push("knowledge.deleted_at IS NULL");
    if (repositoryId) {
      filterClauses.push("(knowledge.scope = 'workspace' OR knowledge.repository_id = ?)");
      filterParams.push(repositoryId);
    }
    if (!input.includeStale) {
      filterClauses.push("knowledge.source_validity NOT IN ('stale', 'invalid')");
      // `valid` is not an indefinite assertion.  Keep the local fallback in
      // lockstep with hosted search by excluding entries whose validity window
      // has elapsed, while allowing open-ended sources.
      filterClauses.push(
        "(knowledge.source_valid_until IS NULL OR julianday(knowledge.source_valid_until) >= julianday(?))",
      );
      filterParams.push(nowIso());
    }
    const statusClause = `knowledge.status IN (${statuses.map(() => "?").join(", ")})`;
    // Callers cap the public limit at 50; layered search adds the rank penalty on top.
    const limit = Math.min(Math.max(input.limit, 1), 50 + CODE_CHANGED_RANK_PENALTY);

    const select = `
           SELECT knowledge.*, knowledge_revision.content
             FROM knowledge
             JOIN knowledge_revision
               ON knowledge_revision.knowledge_id = knowledge.id
              AND knowledge_revision.revision = knowledge.current_revision
             %%JOINS%%
            WHERE %%CLAUSE%%
            %%ORDER%%
            LIMIT ?`;
    const run = (
      clauses: string[],
      params: Array<string | number>,
      order: string,
      cap: number,
      joins = "",
    ) =>
      this.db
        .prepare(
          select
            .replace("%%JOINS%%", joins)
            .replace("%%CLAUSE%%", clauses.join(" AND "))
            .replace("%%ORDER%%", order),
        )
        .all(...params, cap) as Array<Record<string, unknown>>;

    // Two candidate lists fused by reciprocal rank (plan §3.10): a lexical
    // OR-list over the maintained knowledge_fts index ranked by bm25, and an
    // exact substring list for identifiers and compound error codes that do
    // not tokenize. Relevance decides the final order; recency only
    // breaks ties inside each list.
    const candidateCap = Math.max(limit, 50);
    const orQuery = sqliteOrMatchQuery(input.query);
    const lexical = orQuery
      ? run(
          [...filterClauses, statusClause, "knowledge_fts MATCH ?"],
          [...filterParams, ...statuses, orQuery],
          "ORDER BY bm25(knowledge_fts), knowledge.updated_at DESC",
          candidateCap,
          "JOIN knowledge_fts ON knowledge_fts.rowid = knowledge.rowid",
        )
      : [];
    const like = `%${input.query}%`;
    const exact = run(
      [
        ...filterClauses,
        statusClause,
        "(knowledge.title LIKE ? OR knowledge.summary LIKE ? OR knowledge_revision.content LIKE ?)",
      ],
      [...filterParams, ...statuses, like, like, like],
      "ORDER BY knowledge.updated_at DESC",
      candidateCap,
    );
    // Notes whose anchored code changed lose CODE_CHANGED_RANK_PENALTY places.
    // That needs the filesystem, so it is done here rather than in SQL. Only
    // the first limit + penalty candidates can end up in the top `limit`, so
    // only those are mapped (and hashed).
    const demote = !input.includeStale && input.rankCodeChanged !== false;
    const items = reciprocalRankFusion([lexical, exact], (row) => String(row.id))
      .slice(0, demote ? limit + CODE_CHANGED_RANK_PENALTY : limit)
      .map(({ row }) => ({
        ...mapItem(row, this.checkoutDir),
        excerpt: contentExcerpt(row.content),
      }));
    return (demote ? demoteChanged(items) : items).slice(0, limit);
  }

  async get(id: string, includeHistory = true): Promise<KnowledgeDetail> {
    let item = this.db
      .prepare("SELECT * FROM knowledge WHERE id = ? AND workspace_id = ?")
      .get(id, this.workspaceId) as Record<string, unknown> | undefined;
    if (!item) {
      // Old solution IDs stay resolvable through their migration alias.
      item = this.db
        .prepare("SELECT * FROM knowledge WHERE origin_id = ? AND workspace_id = ?")
        .get(`solution:${id}`, this.workspaceId) as Record<string, unknown> | undefined;
    }
    // A retracted item is hidden from retrieval; a deleted tombstone serves nothing.
    if (!item || item.deleted_at != null) throw new Error("Knowledge item not found");
    const knowledgeId = String(item.id);
    const revision = this.db
      .prepare("SELECT * FROM knowledge_revision WHERE knowledge_id = ? AND revision = ?")
      .get(knowledgeId, item.current_revision) as Record<string, unknown> | undefined;
    if (!revision) throw new Error("Knowledge revision missing");
    const evidence = this.db
      .prepare("SELECT * FROM knowledge_evidence WHERE knowledge_id = ? AND revision_id = ?")
      .all(knowledgeId, revision.id)
      .map((row) => {
        const value = row as Record<string, unknown>;
        return {
          ...value,
          details: parseJson(value.details),
          provenance: parseJson(value.provenance),
        };
      });
    const links = this.db
      .prepare(
        "SELECT * FROM knowledge_link WHERE workspace_id = ? AND (from_knowledge_id = ? OR to_knowledge_id = ?)",
      )
      .all(this.workspaceId, knowledgeId, knowledgeId)
      .map((row) => {
        const value = row as Record<string, unknown>;
        return { ...value, provenance: parseJson(value.provenance) };
      });
    const history = includeHistory
      ? (
          this.db
            .prepare(
              "SELECT * FROM knowledge_revision WHERE knowledge_id = ? ORDER BY revision DESC",
            )
            .all(knowledgeId) as Array<Record<string, unknown>>
        ).map((row) => ({
          ...row,
          content: parseJson(row.content, null),
          provenance: parseJson(row.provenance),
        }))
      : undefined;
    return {
      item: mapItem(item, this.checkoutDir),
      revision: {
        ...revision,
        content: parseJson(revision.content, null),
        provenance: parseJson(revision.provenance),
      },
      content: parseJson(revision.content, null),
      evidence,
      links,
      ...(history ? { history } : {}),
    };
  }

  async revise(input: ReviseKnowledgeInput): Promise<KnowledgeRevisionResult> {
    // Anchors hash the working tree, which may move between replays of one
    // operation. expectedRevision is a precondition, not content: the hosted
    // path sets its own when mirroring, and a retry must still match.
    return this.withOperation(input.operationId, reviseHashed(input), () =>
      this.reviseUncached(input),
    );
  }

  /**
   * Record a hosted revision the mirror did not apply (it was not the next
   * revision), so an offline retry of the same operation replays the hosted
   * result instead of applying stale content on top of newer synced content.
   */
  recordHostedRevision(input: ReviseKnowledgeInput, result: KnowledgeRevisionResult) {
    if (!input.operationId || !isOperationId(input.operationId)) return;
    this.db
      .prepare(
        "INSERT OR IGNORE INTO knowledge_operations (operation_id, workspace_id, payload_hash, result_json, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        input.operationId,
        this.workspaceId,
        payloadHash(reviseHashed(input)),
        JSON.stringify(result),
        nowIso(),
      );
  }

  private reviseUncached(input: ReviseKnowledgeInput): KnowledgeRevisionResult {
    // One transaction, so two agents on this machine cannot both build on the same revision.
    return this.db.transaction(() => this.appendRevision(input)).immediate();
  }

  private appendRevision(input: ReviseKnowledgeInput): KnowledgeRevisionResult {
    const repositoryId = input.repositoryId ?? this.repositoryId;
    if (input.scope === "repository" && !repositoryId) {
      throw new Error("repository scope requires repositoryId");
    }
    serialize(input.title, "title");
    serialize(input.summary ?? "", "summary");
    serialize(input.sourceRef ?? "", "sourceRef");
    serialize(input.sourceDigest, "sourceDigest");
    const content = serialize(input.content, "content");
    const provenance = serialize(input.provenance ?? {}, "provenance");
    const item = this.db
      .prepare("SELECT * FROM knowledge WHERE id = ? AND workspace_id = ?")
      .get(input.id, this.workspaceId) as Record<string, unknown> | undefined;
    if (!item) throw new Error("Knowledge item not found");
    if (item.status === "retracted") throw new KnowledgeRetractedError();
    const currentRevision = Number(item.current_revision);
    if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
      throw new KnowledgeStaleError();
    }
    if (input.scope === "repository" && repositoryId !== item.repository_id) {
      throw new Error("A revision cannot change repository scope");
    }
    const revision = currentRevision + 1;
    const revisionId = randomUUID();
    const now = nowIso();
    const resolvedEvidence = this.resolveCaptureEvidence(input);
    const sourceDigest = resolvedEvidence
      ? (resolvedEvidence.evidence[0]?.digest ?? input.sourceDigest)
      : input.sourceDigest;
    const sourceRef = input.sourceRef ?? String(item.source_ref ?? `agent:${this.installationId}`);
    const evidence = input.evidence?.length
      ? input.evidence
      : [
          {
            type: "observation" as const,
            sourceRef,
            sourceDigest,
            sourceValidity: input.sourceValidity ?? "unknown",
            details: resolvedEvidence
              ? { capture: "revision", evidence: resolvedEvidence.evidence }
              : { capture: "revision" },
            provenance: input.provenance ?? {},
          },
        ];
    this.db
      .prepare(
        `INSERT INTO knowledge_revision
             (id, knowledge_id, workspace_id, revision, scope, repository_id, kind, status,
              title, summary, content, provenance, source_digest, source_ref, source_validity,
              source_observed_at, source_valid_from, source_valid_until, source_checked_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'provisional', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        revisionId,
        input.id,
        this.workspaceId,
        revision,
        item.scope,
        item.repository_id ?? null,
        input.kind,
        input.title,
        input.summary ?? null,
        content,
        provenance,
        sourceDigest,
        sourceRef,
        input.sourceValidity ?? "unknown",
        input.sourceObservedAt ?? null,
        input.sourceValidFrom ?? null,
        input.sourceValidUntil ?? null,
        input.sourceCheckedAt ?? null,
        now,
      );
    this.db
      .prepare(
        `UPDATE knowledge SET kind = ?, status = 'provisional', incompatible = ?, title = ?, summary = ?,
             current_revision = ?, source_digest = ?, source_ref = ?, source_validity = ?,
             source_observed_at = ?, source_valid_from = ?, source_valid_until = ?, source_checked_at = ?, updated_at = ?,
             author_installation_id = ?, code_anchors = COALESCE(?, code_anchors)
           WHERE id = ? AND workspace_id = ?`,
      )
      .run(
        input.kind,
        input.incompatible ? 1 : 0,
        input.title,
        input.summary ?? null,
        revision,
        sourceDigest,
        sourceRef,
        input.sourceValidity ?? "unknown",
        input.sourceObservedAt ?? null,
        input.sourceValidFrom ?? null,
        input.sourceValidUntil ?? null,
        input.sourceCheckedAt ?? null,
        now,
        // The reviser owns the new content; independence is judged against them.
        this.installationId,
        input.codeAnchors ? JSON.stringify(input.codeAnchors) : null,
        input.id,
        this.workspaceId,
      );
    const row = this.db.prepare("SELECT rowid FROM knowledge WHERE id = ?").get(input.id) as {
      rowid: number;
    };
    this.db.prepare("DELETE FROM knowledge_fts WHERE rowid = ?").run(row.rowid);
    this.db
      .prepare(
        "INSERT INTO knowledge_fts(rowid, title, summary, content, tags) VALUES (?, ?, ?, ?, ?)",
      )
      .run(row.rowid, input.title, input.summary ?? "", content, input.kind);
    const evidenceInsert = this.db.prepare(
      `INSERT INTO knowledge_evidence
           (id, knowledge_id, revision_id, workspace_id, type, source_ref, source_digest,
            source_validity, observed_at, valid_until, details, provenance, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const entry of evidence) {
      evidenceInsert.run(
        randomUUID(),
        input.id,
        revisionId,
        this.workspaceId,
        entry.type,
        entry.sourceRef,
        entry.sourceDigest,
        entry.sourceValidity ?? "unknown",
        entry.observedAt ?? null,
        entry.validUntil ?? null,
        serialize(entry.details ?? {}, "evidence.details"),
        serialize(entry.provenance ?? {}, "evidence.provenance"),
        now,
      );
    }
    return {
      id: input.id,
      revision,
      status: "provisional",
      reuseRecommendation: "candidate",
    };
  }

  async recordUse(input: RecordKnowledgeUseInput): Promise<RecordKnowledgeUseResult> {
    serialize(input.appliedSummary, "appliedSummary");
    const evidence = serialize(input.verificationEvidence, "verificationEvidence");
    const item = this.db
      .prepare("SELECT * FROM knowledge WHERE id = ? AND workspace_id = ?")
      .get(input.knowledgeId, this.workspaceId) as Record<string, unknown> | undefined;
    if (!item) throw new Error("Knowledge item not found");
    const installationId = input.installationId ?? this.installationId;
    const revision = this.db
      .prepare(
        "SELECT id FROM knowledge_revision WHERE knowledge_id = ? AND workspace_id = ? AND revision = ?",
      )
      .get(input.knowledgeId, this.workspaceId, item.current_revision) as
      | { id: string }
      | undefined;
    const useId = randomUUID();
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO knowledge_use
           (id, knowledge_id, revision_id, workspace_id, installation_id, episode_id, outcome,
            verification_level, applied_summary, verification_evidence, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        useId,
        input.knowledgeId,
        revision?.id ?? null,
        this.workspaceId,
        installationId,
        input.episodeId,
        input.outcome,
        input.verificationLevel ?? "medium",
        input.appliedSummary,
        evidence,
        now,
      );
    const uses = revision
      ? (this.db
          .prepare(
            "SELECT installation_id, outcome FROM knowledge_use WHERE knowledge_id = ? AND workspace_id = ? AND revision_id = ?",
          )
          .all(input.knowledgeId, this.workspaceId, revision.id) as Array<{
          installation_id: string;
          outcome: KnowledgeUseOutcome;
        }>)
      : [];
    const ineffectiveInstallations = new Set(
      uses.filter((use) => use.outcome === "ineffective").map((use) => use.installation_id),
    );
    const independentUse = uses.some(
      (use) => use.outcome === "decisive" && use.installation_id !== installationId,
    );
    // Independence comes from the stored author installation, never from the
    // caller-supplied source_ref. An unknown author is not independent.
    const sourceIndependent =
      item.author_installation_id != null && item.author_installation_id !== installationId;
    const promoted =
      item.status === "provisional" &&
      input.outcome === "decisive" &&
      Boolean(input.episodeId) &&
      (independentUse || sourceIndependent);
    const needsRevalidation =
      ineffectiveInstallations.size >= 2 &&
      !["disputed", "reverted", "retracted"].includes(String(item.status));
    const status = (
      promoted ? "verified" : needsRevalidation ? "needs_revalidation" : item.status
    ) as KnowledgeStatus;
    if (status !== item.status) {
      this.db
        .prepare(
          "UPDATE knowledge SET status = ?, updated_at = ? WHERE id = ? AND workspace_id = ?",
        )
        .run(status, now, input.knowledgeId, this.workspaceId);
    }
    const reuseRecommendation: KnowledgeReuseRecommendation =
      status === "disputed" || status === "reverted" || status === "superseded"
        ? {
            decision: "avoid",
            reason: "The knowledge is quarantined and should not be reused.",
            context: {
              status,
              outcome: input.outcome,
              episodeId: input.episodeId,
              incompatible: true,
            },
          }
        : needsRevalidation || status === "needs_revalidation" || input.outcome === "ineffective"
          ? {
              decision: "revalidate",
              reason: "Additional verification is required before reuse.",
              context: { status, outcome: input.outcome, episodeId: input.episodeId },
            }
          : promoted && status === "verified"
            ? {
                decision: "reuse",
                reason:
                  "Independent decisive evidence verified this knowledge for a matching context.",
                context: { status, outcome: input.outcome, episodeId: input.episodeId },
              }
            : {
                decision: "revalidate",
                reason: "This use did not establish independent evidence for safe reuse.",
                context: { status, outcome: input.outcome, episodeId: input.episodeId },
              };
    return {
      id: useId,
      knowledgeId: input.knowledgeId,
      status,
      promoted,
      needsRevalidation,
      reuseRecommendation,
    };
  }

  async reportConflict(
    input: ReportKnowledgeConflictInput,
  ): Promise<ReportKnowledgeConflictResult> {
    serialize(input.reason, "reason");
    const evidence = serialize(input.evidence, "evidence");
    const item = this.db
      .prepare("SELECT id, current_revision FROM knowledge WHERE id = ? AND workspace_id = ?")
      .get(input.knowledgeId, this.workspaceId) as
      | { id: string; current_revision: number }
      | undefined;
    if (!item) throw new Error("Knowledge item not found");
    const revision = this.db
      .prepare(
        "SELECT id FROM knowledge_revision WHERE knowledge_id = ? AND workspace_id = ? AND revision = ?",
      )
      .get(input.knowledgeId, this.workspaceId, item.current_revision) as
      | { id: string }
      | undefined;
    const conflictId = randomUUID();
    this.db
      .prepare(
        `INSERT INTO knowledge_conflict
           (id, knowledge_id, revision_id, workspace_id, installation_id, episode_id, conflict_summary,
            evidence, incompatible, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(
        conflictId,
        input.knowledgeId,
        revision?.id ?? null,
        this.workspaceId,
        input.installationId ?? this.installationId,
        input.episodeId ?? null,
        input.reason,
        evidence,
        nowIso(),
      );
    const disputed = this.db
      .prepare(
        "UPDATE knowledge SET status = 'disputed', updated_at = ? WHERE id = ? AND workspace_id = ? AND status != 'retracted'",
      )
      .run(nowIso(), input.knowledgeId, this.workspaceId);
    const status = disputed.changes > 0 ? "disputed" : "retracted";
    return {
      id: conflictId,
      knowledgeId: input.knowledgeId,
      status,
      quarantined: true,
      reuseRecommendation: {
        decision: "avoid",
        reason: "A real environment reported a conflict; the knowledge is quarantined.",
        context: { status, incompatible: true, episodeId: input.episodeId },
      },
    };
  }

  /**
   * Apply a hosted lifecycle transition to the local mirror when the network
   * call succeeded. This is intentionally idempotent and a no-op if the item
   * has not been mirrored yet; the next sync page will materialize it.
   */
  applyRemoteStatus(id: string, status: KnowledgeStatus) {
    const localId = this.localIdFor(id);
    this.db
      .prepare("UPDATE knowledge SET status = ?, updated_at = ? WHERE id = ? AND workspace_id = ?")
      .run(status, nowIso(), localId, this.workspaceId);
  }

  /** The account this partition is bound to, or null when unbound. */
  boundAccount(): string | null {
    const row = this.db
      .prepare("SELECT account FROM knowledge_sync_state WHERE workspace_id = ?")
      .get(this.workspaceId) as { account: string | null } | undefined;
    return row?.account ?? null;
  }

  /**
   * Bind this partition's queue, mirror and feed cursor to one server account
   * (a fingerprint, never the credential). The first caller binds it; false
   * when it is already bound to another account, so queued writes and cached
   * notes of one workspace never flush into or mix with another's.
   */
  claimAccount(account: string): boolean {
    this.db
      .prepare(
        `INSERT INTO knowledge_sync_state (workspace_id, last_seq, updated_at, account) VALUES (?, 0, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET account = COALESCE(knowledge_sync_state.account, excluded.account)`,
      )
      .run(this.workspaceId, nowIso(), account);
    const row = this.db
      .prepare("SELECT account FROM knowledge_sync_state WHERE workspace_id = ?")
      .get(this.workspaceId) as { account: string | null };
    return row.account === account;
  }

  /**
   * Record which hosted workspace this partition mirrors, as reported by the
   * server, and move the binding to the credential that reached it: a rotated
   * key for the same workspace keeps its mirror and queue. False when the
   * partition mirrors another workspace, or is bound to another credential
   * and its workspace was never recorded.
   */
  bindRemoteWorkspace(account: string, remoteWorkspace: string): boolean {
    const bind = this.db.transaction(() => {
      const row = this.db
        .prepare(
          "SELECT account, remote_workspace FROM knowledge_sync_state WHERE workspace_id = ?",
        )
        .get(this.workspaceId) as
        | { account: string | null; remote_workspace: string | null }
        | undefined;
      const sameWorkspace = row?.remote_workspace
        ? row.remote_workspace === remoteWorkspace
        : !row?.account || row.account === account;
      if (!sameWorkspace) return false;
      this.db
        .prepare(
          `INSERT INTO knowledge_sync_state (workspace_id, last_seq, updated_at, account, remote_workspace)
           VALUES (?, 0, ?, ?, ?)
           ON CONFLICT(workspace_id) DO UPDATE SET account = excluded.account, remote_workspace = excluded.remote_workspace`,
        )
        .run(this.workspaceId, nowIso(), account, remoteWorkspace);
      return true;
    });
    return bind.immediate();
  }

  /** The last applied feed position for this workspace. */
  lastSyncSeq(): number {
    const row = this.db
      .prepare("SELECT last_seq FROM knowledge_sync_state WHERE workspace_id = ?")
      .get(this.workspaceId) as { last_seq: number } | undefined;
    return Number(row?.last_seq ?? 0);
  }

  /**
   * Ingest one hosted sync page as a single SQLite transaction. The server's
   * current revision replaces what the mirror shows, so every machine reads the
   * same text; a note with unsent edits keeps showing them until the server has
   * something newer than they were based on. (An older server sends no content;
   * its notes get a minimal searchable placeholder.)
   *
   * Applies nothing and returns the notes withdrawn here before their hosted
   * copy was known, when the page holds any: applying them would revive them.
   */
  applySyncPage(items: KnowledgeSearchResult[]): UnsettledWithdrawal[] {
    if (items.length === 0) return [];
    const write = this.db.transaction((): UnsettledWithdrawal[] => {
      // Out-of-order protection: pages carry the feed position; anything at
      // or before the last applied position is stale and skipped, and the
      // position advances atomically with the applied rows.
      const lastSeq = this.lastSyncSeq();
      let maxSeq = lastSeq;
      const unsettled: UnsettledWithdrawal[] = [];
      for (const item of items) {
        const itemSeq = Number(item.seq ?? 0);
        if (itemSeq && itemSeq <= lastSeq) continue;
        if (itemSeq > maxSeq) maxSeq = itemSeq;
        const op = item.originId && !item.deletedAt ? this.withdrawnOp(item.originId) : null;
        if (op) unsettled.push({ op, originId: item.originId!, remoteId: item.id });
      }
      if (unsettled.length > 0) return unsettled;
      for (const item of items) {
        const itemSeq = Number(item.seq ?? 0);
        if (itemSeq && itemSeq <= lastSeq) continue;
        const remoteId = item.id;
        const existing = this.db
          .prepare(
            `SELECT id, remote_revision FROM knowledge
             WHERE workspace_id = ? AND (remote_id = ? OR (origin_id IS NOT NULL AND origin_id = ?))
             LIMIT 1`,
          )
          .get(this.workspaceId, remoteId, item.originId ?? null) as
          | { id: string; remote_revision: number | null }
          | undefined;
        const localId = existing?.id ?? randomUUID();
        const revisionNumber = Math.max(1, Number(item.currentRevision) || 1);
        const withdrawn = item.deletedAt != null || item.status === "retracted";
        if (
          existing &&
          !withdrawn &&
          revisionNumber <= (existing.remote_revision ?? 1) &&
          this.queuedFor(localId).some((entry) => entry.operation === "sync")
        )
          continue;
        const scope = item.scope;
        const repositoryId = item.repositoryId ?? null;
        const status = statusValue(item.status);
        const kind = kindValue(item.kind);
        const sourceValidity = validityValue(item.sourceValidity);
        const now = nowIso();
        const updatedAt = item.updatedAt || now;
        const createdAt = updatedAt;
        // The server is the source of truth for anchors; an older server that
        // sends none leaves the mirrored ones alone.
        const codeAnchors =
          item.codeAnchors === undefined ? null : JSON.stringify(parseAnchors(item.codeAnchors));

        if (!existing) {
          this.db
            .prepare(
              `INSERT INTO knowledge
                 (id, origin_id, remote_id, workspace_id, scope, repository_id, kind, status,
                  title, summary, current_revision, source_digest, source_ref, source_validity,
                  source_observed_at, source_valid_until, deleted_at, created_at, updated_at, code_anchors,
                  incompatible)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              localId,
              item.originId ?? null,
              remoteId,
              this.workspaceId,
              scope,
              repositoryId,
              kind,
              status,
              item.title,
              item.summary ?? null,
              revisionNumber,
              item.sourceDigest,
              item.sourceRef ?? null,
              sourceValidity,
              item.sourceObservedAt ?? null,
              item.sourceValidUntil ?? null,
              item.deletedAt ?? null,
              createdAt,
              updatedAt,
              item.deletedAt ? "[]" : (codeAnchors ?? "[]"),
              item.incompatible ? 1 : 0,
            );
        } else {
          this.db
            .prepare(
              `UPDATE knowledge SET
                 origin_id = COALESCE(?, origin_id), remote_id = ?, scope = ?, repository_id = ?,
                 kind = ?, status = ?, title = ?, summary = ?, current_revision = ?,
                 source_digest = ?, source_ref = ?, source_validity = ?, source_observed_at = ?,
                 source_valid_until = ?, deleted_at = ?, updated_at = ?,
                 code_anchors = CASE WHEN ? IS NOT NULL THEN '[]' ELSE COALESCE(?, code_anchors) END,
                 incompatible = COALESCE(?, incompatible)
               WHERE id = ? AND workspace_id = ?`,
            )
            .run(
              item.originId ?? null,
              remoteId,
              scope,
              repositoryId,
              kind,
              status,
              item.title,
              item.summary ?? null,
              revisionNumber,
              item.sourceDigest,
              item.sourceRef ?? null,
              sourceValidity,
              item.sourceObservedAt ?? null,
              item.sourceValidUntil ?? null,
              item.deletedAt ?? null,
              updatedAt,
              item.deletedAt ?? null,
              codeAnchors,
              item.incompatible === undefined ? null : item.incompatible ? 1 : 0,
              localId,
              this.workspaceId,
            );
        }

        // A hosted delete purges the mirrored body, history and queued writes
        // exactly as a local delete does; no revision or search entry is kept.
        if (item.deletedAt) {
          this.purge(localId, item.deletedAt);
          continue;
        }

        this.db
          .prepare("UPDATE knowledge SET remote_revision = ? WHERE id = ?")
          .run(revisionNumber, localId);
        // Offline edits numbered past the server's revision were published under
        // another number or kept as a conflict copy. A retracted note keeps them
        // as history, since it will not get further revisions.
        if (!withdrawn) {
          this.db
            .prepare("DELETE FROM knowledge_revision WHERE knowledge_id = ? AND revision > ?")
            .run(localId, revisionNumber);
        }
        const revision = this.db
          .prepare(
            "SELECT id, content, source_digest FROM knowledge_revision WHERE knowledge_id = ? AND revision = ?",
          )
          .get(localId, revisionNumber) as
          | { id: string; content: string; source_digest: string }
          | undefined;
        const revisionId = revision?.id ?? randomUUID();
        const content =
          feedContent(item) ??
          (revision?.source_digest === item.sourceDigest
            ? revision.content
            : serialize({ summary: item.summary ?? "", remoteId }, "sync.content"));
        const provenance = JSON.stringify(item.provenance ?? {});
        if (!revision) {
          this.db
            .prepare(
              `INSERT INTO knowledge_revision
                 (id, knowledge_id, workspace_id, revision, scope, repository_id, kind, status,
                  title, summary, content, provenance, source_digest, source_ref, source_validity,
                  source_observed_at, source_valid_until, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              revisionId,
              localId,
              this.workspaceId,
              revisionNumber,
              scope,
              repositoryId,
              kind,
              status,
              item.title,
              item.summary ?? null,
              content,
              provenance,
              item.sourceDigest,
              item.sourceRef ?? null,
              sourceValidity,
              item.sourceObservedAt ?? null,
              item.sourceValidUntil ?? null,
              createdAt,
            );
        } else {
          this.db
            .prepare(
              `UPDATE knowledge_revision SET kind = ?, content = ?, provenance = COALESCE(?, provenance),
                 status = ?, title = ?, summary = ?,
                 source_digest = ?, source_ref = ?, source_validity = ?,
                 source_observed_at = ?, source_valid_until = ?
               WHERE id = ? AND workspace_id = ?`,
            )
            .run(
              kind,
              content,
              item.provenance ? provenance : null,
              status,
              item.title,
              item.summary ?? null,
              item.sourceDigest,
              item.sourceRef ?? null,
              sourceValidity,
              item.sourceObservedAt ?? null,
              item.sourceValidUntil ?? null,
              revision.id,
              this.workspaceId,
            );
        }

        const row = this.db.prepare("SELECT rowid FROM knowledge WHERE id = ?").get(localId) as {
          rowid: number;
        };
        this.db.prepare("DELETE FROM knowledge_fts WHERE rowid = ?").run(row.rowid);
        this.db
          .prepare(
            "INSERT INTO knowledge_fts(rowid, title, summary, content, tags) VALUES (?, ?, ?, ?, ?)",
          )
          .run(row.rowid, item.title, item.summary ?? "", content, kind);
      }
      if (maxSeq > lastSeq) {
        this.db
          .prepare(
            `INSERT INTO knowledge_sync_state (workspace_id, last_seq, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(workspace_id) DO UPDATE SET last_seq = excluded.last_seq, updated_at = excluded.updated_at`,
          )
          .run(this.workspaceId, maxSeq, nowIso());
      }
      return [];
    });
    return write.immediate();
  }

  async link(input: LinkKnowledgeInput): Promise<KnowledgeLinkResult> {
    return this.insertLink(input);
  }

  private insertLink(input: LinkKnowledgeInput): KnowledgeLinkResult {
    if (input.fromKnowledgeId === input.toKnowledgeId) {
      throw new Error("A knowledge item cannot link to itself");
    }
    const endpoints = this.db
      .prepare("SELECT id FROM knowledge WHERE workspace_id = ? AND id IN (?, ?)")
      .all(this.workspaceId, input.fromKnowledgeId, input.toKnowledgeId) as Array<{ id: string }>;
    if (endpoints.length !== 2) throw new Error("Knowledge link endpoint not found");
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO knowledge_link
           (id, workspace_id, from_knowledge_id, to_knowledge_id, link_type, evidence, provenance, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        this.workspaceId,
        input.fromKnowledgeId,
        input.toKnowledgeId,
        input.linkType,
        input.evidence ?? null,
        serialize(input.provenance ?? {}, "provenance"),
        nowIso(),
      );
    return { id, ...input };
  }
}

type KnowledgeTrpcClient = HostedTrpcClient & {
  knowledge: {
    remember: { mutate(input: Record<string, unknown>): Promise<KnowledgeRememberResult> };
    revise: { mutate(input: Record<string, unknown>): Promise<KnowledgeRevisionResult> };
    search: { query(input: Record<string, unknown>): Promise<KnowledgeSearchResult[]> };
    get: { query(input: Record<string, unknown>): Promise<KnowledgeDetail> };
    recordUse: { mutate(input: Record<string, unknown>): Promise<RecordKnowledgeUseResult> };
    reportConflict: {
      mutate(input: Record<string, unknown>): Promise<ReportKnowledgeConflictResult>;
    };
    sync: { query(input: Record<string, unknown>): Promise<KnowledgeSyncResult> };
    link: { mutate(input: Record<string, unknown>): Promise<KnowledgeLinkResult> };
    retract: { mutate(input: Record<string, unknown>): Promise<{ id: string; status: string }> };
    delete: { mutate(input: Record<string, unknown>): Promise<{ id: string; deleted: boolean }> };
  };
};

/**
 * What a caller was shown while offline. Local numbering runs ahead of the
 * server's when edits are queued, so the number an agent hands back is
 * translated to the hosted revision its text is based on. Kept per config
 * object, which is one agent session: some of its tool calls open their own backend.
 */
type OfflineRead = {
  shown: number;
  base: number | undefined;
  /** Queue id when what was shown is the caller's own unsent edit. */
  edit?: string;
};
const offlineReads = new WeakMap<ServerConfig, Map<string, OfflineRead>>();

class RemoteKnowledgeBackend implements KnowledgeBackend {
  private readonly trpc: KnowledgeTrpcClient;
  private readonly repositoryId?: string;
  private readonly mirror: LocalKnowledgeBackend;

  /** Server + credential fingerprint; the mirror is bound to it on first write or successful call. */
  private readonly account: string | null;
  private readonly serverUrl: string;
  private readonly offlineReads: Map<string, OfflineRead>;

  constructor(config: ServerConfig) {
    this.trpc = createTrpcClient(config) as KnowledgeTrpcClient;
    this.repositoryId = config.repositoryId || undefined;
    this.mirror = new LocalKnowledgeBackend({
      dbPath: config.localDbPath,
      workspaceId: config.workspaceId || "local",
      repositoryId: this.repositoryId,
      installationId: config.installationId || undefined,
    });
    this.account = knowledgeAccount(config);
    this.serverUrl = config.serverUrl;
    this.offlineReads = offlineReads.get(config) ?? new Map();
    offlineReads.set(config, this.offlineReads);
  }

  private boundElsewhere() {
    const bound = this.mirror.boundAccount();
    return Boolean(this.account && bound && bound !== this.account);
  }

  /**
   * Run before every operation. The server picks the workspace from the
   * credential, not from config, so a mirror bound under another credential is
   * not read, queued into, flushed or pulled until the server confirms that
   * this one reaches the same workspace (a rotated key).
   */
  private async ready() {
    if (!this.boundElsewhere()) return;
    let workspaceId: string | undefined;
    try {
      ({ workspaceId } = await this.trpc.knowledge.sync.query({ limit: 1 }));
    } catch (error) {
      throw new KnowledgeAccountMismatchError(
        `was filled under another API key, and the server could not confirm this one uses the same workspace (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    this.confirmWorkspace(workspaceId);
    if (this.boundElsewhere()) throw new KnowledgeAccountMismatchError();
  }

  /** Tie the mirror to the workspace the server reported; throws when it mirrors another one. */
  private confirmWorkspace(workspaceId: string | undefined) {
    if (!this.account || !workspaceId) return;
    // Workspace ids are only unique per server (self-hosted ones share defaults).
    const remote = `${this.serverUrl}\0${workspaceId}`;
    if (!this.mirror.bindRemoteWorkspace(this.account, remote)) {
      throw new KnowledgeAccountMismatchError();
    }
  }

  /**
   * Bind the mirror to this account. False when another process bound it to a
   * different credential since `ready()`: the mirror must not be written then.
   */
  private bind(): boolean {
    return !this.account || this.mirror.claimAccount(this.account);
  }

  /** Before saving a write locally and queueing it: both belong to the account that made it. */
  private bindForQueue() {
    if (!this.bind()) throw new KnowledgeAccountMismatchError();
  }

  /** Apply a withdrawal made before the note's hosted copy was known. */
  private async settle({ op, originId, remoteId }: UnsettledWithdrawal) {
    await this.trpc.knowledge[op].mutate({ knowledgeId: remoteId });
    this.mirror.setRemoteId(originId, remoteId);
  }

  /** Remember what an offline read showed, in case the caller edits it. */
  private shownOffline(item: { id: string; currentRevision: number }) {
    this.offlineReads.set(item.id, {
      shown: item.currentRevision,
      base: this.mirror.revisions(item.id)?.hosted,
    });
  }

  /** Hosted revision behind the number the caller was shown; without one, what this mirror holds. */
  private hostedRevision(localId: string, shown: number | undefined): number | undefined {
    const offline = this.offlineReads.get(localId);
    if (shown !== undefined && shown !== offline?.shown) return shown;
    return offline ? offline.base : this.mirror.revisions(localId)?.hosted;
  }

  /**
   * Send a write now, or say why it has to be queued. Writes already queued
   * for the same notes go first, so the server sees them in order. A write
   * the server refuses is an error, not something to retry.
   */
  private async send<T>(
    localIds: string[],
    call: () => Promise<T>,
  ): Promise<{ result: T } | { reason: string }> {
    for (const id of localIds) {
      if (!(await this.flushNote(id)))
        return { reason: "earlier changes to this memory are still waiting to be sent" };
    }
    try {
      return { result: await call() };
    } catch (error) {
      if (isRejection(error)) throw error;
      return { reason: messageOf(error) };
    }
  }

  /** Send a note's queued writes. False when some could not be sent yet. */
  private async flushNote(localId: string): Promise<boolean> {
    const queued = this.mirror.queuedFor(localId);
    if (queued.length === 0) return true;
    if (!this.bind()) return false;
    await this.flush(
      queued.map((entry) => entry.id),
      true,
    );
    return this.mirror.queuedFor(localId).length === 0;
  }

  close() {
    this.mirror.close();
  }

  list(input: { repositoryId?: string; limit?: number } = {}) {
    // Reads no network, so a changed key is confirmed by the next sync instead.
    if (this.boundElsewhere()) {
      throw new KnowledgeAccountMismatchError(
        "was filled under another API key (run `clanker sync` to confirm it is the same workspace)",
      );
    }
    return this.mirror.list(input);
  }

  async retract(id: string): Promise<{ id: string; status: "retracted" }> {
    await this.withdraw(id, "retract");
    return { id, status: "retracted" };
  }

  async delete(id: string): Promise<{ id: string; deleted: true }> {
    await this.withdraw(id, "delete");
    return { id, deleted: true };
  }

  /**
   * Retract or delete on the server first, then in the mirror. A server
   * failure is an error and changes nothing here: reporting success would
   * leave the note live for the whole team. A note that never reached the
   * server is withdrawn locally along with its queued writes; if an earlier
   * attempt did reach it, the next sync withdraws that copy.
   */
  private async withdraw(id: string, op: WithdrawOp) {
    await this.ready();
    const localId = this.mirror.localIdFor(id);
    if (this.mirror.withdrawUnpublished(localId, op)) return;
    try {
      await this.trpc.knowledge[op].mutate({ knowledgeId: this.mirror.remoteIdFor(id) });
    } catch (error) {
      throw new Error(
        `The server did not ${op} this memory, so nothing changed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    // The server accepted this id, so the mirrored row is that note whichever
    // credential the mirror is bound to by now. Its queued writes go too: a
    // queued revision would bring a retracted note back.
    this.mirror.discardPending(localId);
    try {
      await this.mirror[op](localId);
    } catch {
      // Not mirrored on this machine; there is no local copy to change.
    }
  }

  async remember(input: RememberKnowledgeInput) {
    assertScope(input, this.repositoryId);
    serialize(input.content, "content");
    await this.ready();
    // Without an explicit origin, an operation-ID capture derives a stable
    // one so an offline replay hashes the same payload as the first attempt.
    const originId =
      input.originId ?? (input.operationId ? `op:${input.operationId}` : randomUUID());
    const payload = {
      ...input,
      originId,
      sourceRef: input.sourceRef,
      sourceValidity: input.sourceValidity ?? "unknown",
      scope: input.scope ?? "workspace",
      repositoryId: input.repositoryId ?? this.repositoryId,
      provenance: input.provenance ?? {},
      evidence: input.evidence ?? [],
    };
    let result: KnowledgeRememberResult;
    try {
      result = await this.trpc.knowledge.remember.mutate(payload);
    } catch (error) {
      if (isRejection(error)) throw error;
      this.bindForQueue();
      const local = await this.mirror.remember({ ...input, originId });
      this.mirror.queuePending("remember", payload, { knowledgeId: local.id, originId });
      return {
        ...local,
        queued: true,
        warning: `Remote publication queued locally: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const saved = { ...result, originId: result.originId ?? originId };
    // Published, but the mirror was taken by another credential meanwhile.
    if (!this.bind()) return saved;
    const mirror = await this.mirror.remember({ ...input, originId, remoteId: result.id });
    this.mirror.setRemoteId(originId, result.id);
    return { ...saved, reused: result.reused ?? mirror.reused };
  }

  async revise(input: ReviseKnowledgeInput) {
    assertScope(input, this.repositoryId);
    serialize(input.content, "content");
    await this.ready();
    // Listings and the team index show mirror ids; the server knows remote ids.
    const localId = this.mirror.localIdFor(input.id);
    // Always an operation id: when only the reply is lost, sending the edit
    // again must return the first result, not conflict with itself.
    const operationId = input.operationId ?? `op_${randomUUID()}`;
    const payload = () => {
      const remoteId = this.mirror.remoteIdFor(localId);
      return {
        ...input,
        id: remoteId,
        knowledgeId: remoteId,
        operationId,
        expectedRevision: this.hostedRevision(localId, input.expectedRevision),
        sourceValidity: input.sourceValidity ?? "unknown",
        scope: input.scope ?? "workspace",
        repositoryId: input.repositoryId ?? this.repositoryId,
        provenance: input.provenance ?? {},
        evidence: input.evidence ?? [],
      };
    };
    const sent = await this.send([localId], () =>
      this.trpc.knowledge.revise.mutate(payload()),
    ).catch((error: unknown) => {
      if (refusedAsRetracted(error)) {
        this.mirror.applyRetraction(localId);
        throw new KnowledgeRetractedError();
      }
      if (errorCode(error) === "CONFLICT") {
        // The server uses one code for both; only a stale base needs a new read.
        throw /operation id/i.test(messageOf(error)) ? error : new KnowledgeStaleError();
      }
      throw error;
    });
    if ("reason" in sent) return this.reviseOffline(input, localId, payload(), sent.reason);
    const { result } = sent;
    this.offlineReads.delete(localId);
    if (!this.bind()) return result;
    // Apply the hosted revision to the mirror under the same operation id, with
    // the server's anchors, so the session index sees it now and an offline
    // retry of this operation replays instead of re-anchoring. Only when it is
    // the mirror's next revision: a replayed older revision must not land on
    // top of newer synced content. Anything else is left to sync.
    try {
      await this.mirror.revise({
        ...input,
        id: localId,
        expectedRevision: result.revision - 1,
        codeAnchors: result.codeAnchors ?? input.codeAnchors,
      });
      this.mirror.setHostedRevision(localId, result.revision);
    } catch {
      // Not mirrored, or the mirror is at another revision: sync repairs it,
      // and a retry of this operation must replay rather than apply.
      this.mirror.recordHostedRevision({ ...input, id: localId }, result);
    }
    return result;
  }

  /**
   * Offline-first corrections: apply the revision to the mirror now and queue
   * it with the hosted revision it was based on, so publishing it later can
   * tell whether someone else got there first.
   */
  private async reviseOffline(
    input: ReviseKnowledgeInput,
    localId: string,
    payload: Record<string, unknown> & { expectedRevision: number | undefined },
    reason: string,
  ) {
    this.bindForQueue();
    const current = this.mirror.revisions(localId)?.current;
    if (current && input.expectedRevision !== undefined && input.expectedRevision < current)
      throw new KnowledgeStaleError();
    let local: KnowledgeRevisionResult;
    try {
      local = await this.mirror.revise({ ...input, id: localId, expectedRevision: undefined });
    } catch (mirrorError) {
      if (mirrorError instanceof KnowledgeRetractedError) throw mirrorError;
      this.mirror.queuePending("sync", payload, { knowledgeId: localId });
      throw new Error(`Remote knowledge revision queued locally: ${reason}`);
    }
    const edit = this.mirror.queuePending("sync", payload, { knowledgeId: localId });
    // The mirror's text now builds on the revision the caller read, even if
    // that one had not been pulled yet.
    if (payload.expectedRevision && this.mirror.revisions(localId)?.published)
      this.mirror.setHostedRevision(localId, payload.expectedRevision);
    this.offlineReads.set(localId, {
      shown: local.revision,
      base: payload.expectedRevision,
      edit,
    });
    return {
      ...local,
      queued: true,
      warning: `Remote revision queued locally: ${reason}`,
    } as KnowledgeRevisionResult & { queued: boolean; warning: string };
  }

  async search(input: SearchKnowledgeInput) {
    assertScope(input, this.repositoryId);
    await this.ready();
    const demote = !input.includeStale && input.rankCodeChanged !== false;
    let hosted: KnowledgeSearchResult[];
    try {
      const { rankCodeChanged: _rank, ...query } = input;
      hosted = await this.trpc.knowledge.search.query({
        ...query,
        // Room for the code-changed penalty, applied below from the synced anchors.
        // The hosted API caps at 50, so at limits 48-50 the penalty has less room.
        limit: Math.min(demote ? input.limit + CODE_CHANGED_RANK_PENALTY : input.limit, 50),
        repositoryId: input.repositoryId ?? this.repositoryId,
        statuses: input.statuses ?? ["verified", "provisional"],
        includeStale: input.includeStale ?? false,
      });
    } catch {
      const local = await this.mirror.search(input);
      // A hit shows an excerpt: it does not replace what `get` showed.
      for (const item of local) if (!this.offlineReads.has(item.id)) this.shownOffline(item);
      return local;
    }
    const marked = this.markCodeChanged(hosted);
    return (demote ? demoteChanged(marked) : marked).slice(0, input.limit);
  }

  async get(id: string, includeHistory = true): Promise<KnowledgeDetail> {
    await this.ready();
    // Team index entries carry mirror ids; the server knows the note by its remote id.
    const localId = this.mirror.localIdFor(id);
    // Unsent edits go first, so callers read their own writes.
    if (await this.flushNote(localId)) {
      try {
        const detail = await this.trpc.knowledge.get.query({
          id: this.mirror.remoteIdFor(id),
          includeHistory,
        });
        this.offlineReads.delete(localId);
        return { ...detail, item: this.markCodeChanged([detail.item])[0]! };
      } catch (error) {
        // Gone on the server: the copy here must not outlive it until the next sync.
        if (isRejection(error) && this.mirror.revisions(localId)?.published) throw error;
      }
    }
    const detail = await this.mirror.get(localId, includeHistory);
    this.shownOffline(detail.item);
    return detail;
  }

  /** Flag hosted hits whose synced code anchors changed in this checkout. */
  private markCodeChanged<T extends KnowledgeItem>(items: T[]): T[] {
    return items.map((item) => {
      const codeAnchors = parseAnchors(item.codeAnchors);
      if (!anchorsChanged(codeAnchors)) return { ...item, codeAnchors, codeChanged: false };
      return {
        ...item,
        codeAnchors,
        codeChanged: true,
        stale: true,
        reuseRecommendation:
          item.reuseRecommendation === "reuse" ? "candidate" : item.reuseRecommendation,
      };
    });
  }

  async recordUse(input: RecordKnowledgeUseInput) {
    serialize(input.appliedSummary, "appliedSummary");
    serialize(input.verificationEvidence, "verificationEvidence");
    await this.ready();
    const localId = this.mirror.localIdFor(input.knowledgeId);
    const payload = this.reportPayload(input, localId);
    const sent = await this.send([localId], () =>
      this.trpc.knowledge.recordUse.mutate({
        ...payload(),
        knowledgeId: this.mirror.remoteIdFor(localId),
      }),
    );
    if ("reason" in sent) {
      this.bindForQueue();
      const local = await this.mirror.recordUse({ ...input, knowledgeId: localId });
      this.mirror.queuePending("record_use", payload(), { knowledgeId: localId });
      return {
        ...local,
        reuseRecommendation: {
          ...local.reuseRecommendation,
          decision: "revalidate" as const,
          reason: "Evidence was recorded locally; remote verification is still pending.",
        },
      };
    }
    const { result } = sent;
    // A successful hosted transition must be reflected in the fallback
    // mirror too. Record the evidence when the item is present, then apply
    // the hosted status as the authority (the remote may have more uses).
    try {
      await this.mirror.recordUse({ ...input, knowledgeId: localId });
      this.mirror.applyRemoteStatus(localId, result.status);
    } catch {
      // The item may not have been downloaded yet, or the mirror may be
      // temporarily unavailable; the next sync page will repair it.
    }
    return result;
  }

  async reportConflict(input: ReportKnowledgeConflictInput) {
    serialize(input.reason, "reason");
    serialize(input.evidence, "evidence");
    await this.ready();
    const localId = this.mirror.localIdFor(input.knowledgeId);
    const payload = this.reportPayload(input, localId);
    const sent = await this.send([localId], () =>
      this.trpc.knowledge.reportConflict.mutate({
        ...payload(),
        knowledgeId: this.mirror.remoteIdFor(localId),
      }),
    );
    if ("reason" in sent) {
      this.bindForQueue();
      const local = await this.mirror.reportConflict({ ...input, knowledgeId: localId });
      this.mirror.queuePending("report_conflict", payload(), { knowledgeId: localId });
      return {
        ...local,
        reuseRecommendation: {
          ...local.reuseRecommendation,
          reason: "Conflict was recorded locally; remote quarantine is still pending.",
        },
      };
    }
    const { result } = sent;
    // Quarantine is a hosted state transition, not merely an outbox event.
    // Apply it locally so network fallback cannot resurrect the item.
    try {
      await this.mirror.reportConflict({ ...input, knowledgeId: localId });
      this.mirror.applyRemoteStatus(localId, result.status);
    } catch {
      // The next sync page will add the remote item if it was not mirrored.
    }
    return result;
  }

  /**
   * A use or conflict report as the server gets it: pinned to the revision the
   * caller worked with, and safe to send twice.
   */
  private reportPayload(input: { revision?: number }, localId: string) {
    const operationId = `op_${randomUUID()}`;
    return () => ({
      ...input,
      knowledgeId: localId,
      operationId,
      revision: this.hostedRevision(localId, input.revision),
    });
  }

  async link(input: LinkKnowledgeInput) {
    serialize(input.provenance ?? {}, "provenance");
    await this.ready();
    const local = {
      ...input,
      fromKnowledgeId: this.mirror.localIdFor(input.fromKnowledgeId),
      toKnowledgeId: this.mirror.localIdFor(input.toKnowledgeId),
      provenance: input.provenance ?? {},
    };
    const sent = await this.send([local.fromKnowledgeId, local.toKnowledgeId], () =>
      this.trpc.knowledge.link.mutate(this.hostedLink(local)),
    );
    if ("result" in sent) return sent.result;
    this.bindForQueue();
    const result = await this.mirror.link(local);
    this.mirror.queuePending("link", local, { knowledgeId: local.fromKnowledgeId });
    return result;
  }

  private hostedLink<T extends { fromKnowledgeId?: unknown; toKnowledgeId?: unknown }>(link: T) {
    return {
      ...link,
      fromKnowledgeId: this.mirror.remoteIdFor(String(link.fromKnowledgeId)),
      toKnowledgeId: this.mirror.remoteIdFor(String(link.toKnowledgeId)),
    };
  }

  async sync(input: { cursor?: string; limit?: number }) {
    await this.ready();
    const result = await this.trpc.knowledge.sync.query({
      // Resume from the last applied feed position unless the caller pins a
      // cursor explicitly. The cursor covers the whole workspace, so the feed
      // is never filtered by repository: a filtered page would move the cursor
      // past other repositories' notes. Reads filter locally.
      cursor:
        input.cursor ??
        (this.mirror.lastSyncSeq() > 0 ? String(this.mirror.lastSyncSeq()) : undefined),
      limit: input.limit ?? 50,
    });
    this.confirmWorkspace(result.workspaceId);
    if (!result.workspaceId && !this.bind()) throw new KnowledgeAccountMismatchError();
    // The mirror is updated before the page is returned so callers can safely
    // checkpoint nextCursor knowing the local fallback has converged through
    // the same boundary.
    let items = result.items;
    for (;;) {
      const unsettled = this.mirror.applySyncPage(items);
      if (unsettled.length === 0) return result;
      for (const withdrawal of unsettled) await this.settle(withdrawal);
      const settled = new Map(unsettled.map(({ remoteId, op }) => [remoteId, op]));
      items = items.map((item) => {
        const op = settled.get(item.id);
        if (op === "retract") return { ...item, status: "retracted" as const };
        if (op !== "delete") return item;
        return { ...item, title: "", summary: null, codeAnchors: [], deletedAt: nowIso() };
      });
    }
  }

  async syncPending(): Promise<KnowledgeOutboxResult> {
    await this.ready();
    const now = Date.now();
    const pending = this.mirror.listPending();
    const due = pending.filter((item) => {
      const waited = now - Date.parse(item.updatedAt ?? nowIso());
      // Backoff spaces out retries; a write that was never tried goes out now.
      return item.attempts === 0 || waited >= this.mirror.outboxBackoffMs(item.attempts);
    });
    const result = await this.flush(due.map((item) => item.id));
    return { ...result, remaining: this.mirror.listPending().length };
  }

  /** Send queued writes in order. `stopOnFailure` when nothing after a failure could go out. */
  private async flush(ids: string[], stopOnFailure = false) {
    let attempted = 0;
    let synced = 0;
    const warnings: string[] = [];
    const work = [...ids];
    for (const id of work) {
      if (!this.mirror.claimPending(id)) continue;
      // Read after claiming: publishing an earlier write may have rebased this one.
      const item = this.mirror.queued(id)!;
      attempted += 1;
      try {
        await this.publish(item);
        this.mirror.markPending(id, "synced");
        synced += 1;
      } catch (error) {
        if (!isRejection(error)) {
          // The backoff on attempts throttles the retry cadence.
          this.mirror.markPending(id, "failed", error);
          warnings.push(`Knowledge queue item ${id} remains pending.`);
          if (stopOnFailure) break;
          continue;
        }
        const refused = this.refused(item, error);
        warnings.push(refused.warning);
        work.push(...refused.queued);
      }
    }
    return { attempted, synced, warnings };
  }

  private async publish(item: KnowledgePendingRecord) {
    const payload = JSON.parse(item.payload) as Record<string, unknown>;
    const localId = this.mirror.localIdFor(
      String(item.knowledgeId ?? payload.knowledgeId ?? payload.id),
    );
    if (item.operation === "remember") {
      const result = await this.trpc.knowledge.remember.mutate(payload);
      const withdrawal = item.originId && this.mirror.markPublished(item.originId, result.id);
      if (withdrawal) await this.settle(withdrawal);
      return;
    }
    if (item.operation === "link") {
      for (const end of [payload.fromKnowledgeId, payload.toKnowledgeId])
        if (this.mirror.revisions(String(end))?.published === false)
          throw new Error("The linked memory is not published yet");
      await this.trpc.knowledge.link.mutate(this.hostedLink(payload));
      return;
    }
    const knowledgeId = this.mirror.remoteIdFor(localId);
    if (item.operation === "sync") {
      const base = payload.expectedRevision as number | undefined;
      const { revision } = await this.trpc.knowledge.revise.mutate({
        ...payload,
        id: knowledgeId,
        knowledgeId,
      });
      this.mirror.editPublished(localId, base, revision);
      // Only the agent whose edit this was has seen the text now hosted.
      const read = this.offlineReads.get(localId);
      if (read?.edit === item.id) read.base = revision;
      return;
    }
    const report = { ...payload, knowledgeId };
    const { status } =
      item.operation === "record_use"
        ? await this.trpc.knowledge.recordUse.mutate(report)
        : await this.trpc.knowledge.reportConflict.mutate(report);
    this.mirror.applyRemoteStatus(localId, status);
  }

  /** The server will never take this write: keep what can be kept, drop the rest, and say so. */
  private refused(
    item: KnowledgePendingRecord,
    error: unknown,
  ): { warning: string; queued: string[] } {
    const code = errorCode(error);
    if (item.operation === "sync" && item.knowledgeId && refusedAsRetracted(error)) {
      this.mirror.applyRetraction(item.knowledgeId);
      return {
        warning: `Memory ${item.knowledgeId} was retracted, so an edit made offline was not published.`,
        queued: [],
      };
    }
    if (item.operation === "sync" && code === "CONFLICT") {
      const fork = this.mirror.forkConflict(item.id);
      if (fork)
        return {
          warning: `Memory ${this.mirror.remoteIdFor(item.knowledgeId!)} was revised elsewhere before an edit made offline was published. The edit was kept as memory ${fork.copyId}, linked conflicts_with; merge the two and retract one.`,
          queued: fork.queued,
        };
    }
    this.mirror.dropPending(item.id);
    const what =
      item.operation === "sync"
        ? "edit"
        : item.operation === "remember"
          ? "memory"
          : item.operation === "link"
            ? "link"
            : "report";
    return {
      warning: `The server refused a queued ${what}${item.knowledgeId ? ` (memory ${item.knowledgeId})` : ""}, so it stays on this machine only: ${messageOf(error)}`,
      queued: [],
    };
  }
}

export function createKnowledgeBackend(
  config: ServerConfig,
  mode: ClankerMode = modeForSource(config, "configured"),
): KnowledgeBackend {
  return mode === "local"
    ? new LocalKnowledgeBackend({
        dbPath: config.localDbPath,
        workspaceId: config.workspaceId || "local",
        repositoryId: config.repositoryId || undefined,
        installationId: config.installationId || undefined,
      })
    : new RemoteKnowledgeBackend(config);
}
