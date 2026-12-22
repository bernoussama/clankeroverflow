import { relations, sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { user } from "./auth";
import { workspace } from "./workspaces";

/** The deliberately small set of knowledge envelopes shared by a team. */
export const KNOWLEDGE_KINDS = ["fix", "fact", "decision", "runbook", "entity"] as const;
export type KnowledgeKind = (typeof KNOWLEDGE_KINDS)[number];

/**
 * Keep knowledge on the same evidence-driven lifecycle as hosted solutions.
 * New team writes are provisional until a later verified use promotes them.
 */
export const KNOWLEDGE_STATUSES = [
  "provisional",
  "verified",
  "needs_revalidation",
  "disputed",
  "superseded",
  "reverted",
  "retracted",
  "legacy",
] as const;
export type KnowledgeStatus = (typeof KNOWLEDGE_STATUSES)[number];

export const KNOWLEDGE_SCOPES = ["workspace", "repository"] as const;
export type KnowledgeScope = (typeof KNOWLEDGE_SCOPES)[number];

/** Source freshness is separate from the lifecycle status of the knowledge. */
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

export const KNOWLEDGE_USE_OUTCOMES = ["decisive", "partial", "ineffective"] as const;
export type KnowledgeUseOutcome = (typeof KNOWLEDGE_USE_OUTCOMES)[number];

/** Typed edges are intentionally explicit so retrieval can reason about them. */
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

export type KnowledgePayload = Record<string, unknown> | unknown[] | string | number | boolean;
export type KnowledgeProvenance = Record<string, unknown>;

/**
 * The current envelope is a searchable projection. Content and evidence are
 * immutable rows below; lifecycle/source fields here point at their current
 * state without rewriting historical revisions.
 */
export const knowledge = pgTable(
  "knowledge",
  {
    id: text("id").primaryKey(),
    /** Stable client-generated key used for idempotent local->hosted sync. */
    originId: text("origin_id"),
    workspaceId: text("workspace_id")
      .notNull()
      .default("default")
      .references(() => workspace.id, { onDelete: "restrict" }),
    scope: text("scope").$type<KnowledgeScope>().notNull().default("workspace"),
    repositoryId: text("repository_id"),
    kind: text("kind").$type<KnowledgeKind>().notNull(),
    status: text("status").$type<KnowledgeStatus>().notNull().default("provisional"),
    title: text("title").notNull(),
    summary: text("summary"),
    currentRevision: integer("current_revision").notNull().default(1),
    /** Sync feed position (plan §3.11); reassigned at commit on every insert/update, so seq order is commit order (migration 0015). */
    seq: bigserial("seq", { mode: "number" }),
    /** Self-reported applicability: true blocks reuse without quarantining. */
    incompatible: boolean("incompatible").notNull().default(false),
    /**
     * Files the note depends on: [{ repo, path, sha256, blob? }] with repo identity and
     * repo-relative paths, never machine paths. Clients check them against
     * their own checkout; a changed file ranks the note lower.
     */
    codeAnchors: jsonb("code_anchors")
      .$type<Array<{ repo: string; path: string; sha256: string; blob?: string }>>()
      .notNull()
      .default([]),
    sourceDigest: text("source_digest").notNull(),
    sourceRef: text("source_ref"),
    /**
     * Authenticated installation that created the note. Trust independence is
     * derived from this, never from the caller-supplied sourceRef. Null when
     * unknown (pre-migration rows without an `agent:<id>` source ref).
     */
    authorInstallationId: text("author_installation_id"),
    sourceValidity: text("source_validity")
      .$type<KnowledgeSourceValidity>()
      .notNull()
      .default("unknown"),
    sourceObservedAt: timestamp("source_observed_at", { withTimezone: true }),
    sourceValidFrom: timestamp("source_valid_from", { withTimezone: true }),
    sourceValidUntil: timestamp("source_valid_until", { withTimezone: true }),
    sourceCheckedAt: timestamp("source_checked_at", { withTimezone: true }),
    /** Tombstones remain visible to sync consumers instead of being deleted. */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    index("knowledge_workspace_idx").on(table.workspaceId),
    index("knowledge_workspace_scope_idx").on(table.workspaceId, table.scope),
    index("knowledge_workspace_repository_idx").on(table.workspaceId, table.repositoryId),
    index("knowledge_workspace_kind_status_idx").on(table.workspaceId, table.kind, table.status),
    uniqueIndex("knowledge_workspace_origin_unique").on(table.workspaceId, table.originId),
    check("knowledge_kind_check", sql`${table.kind} in ('fact', 'decision', 'runbook', 'entity')`),
    check(
      "knowledge_status_check",
      sql`${table.status} in ('provisional', 'verified', 'needs_revalidation', 'disputed', 'superseded', 'reverted', 'legacy')`,
    ),
    check("knowledge_scope_check", sql`${table.scope} in ('workspace', 'repository')`),
    check(
      "knowledge_repository_scope_check",
      sql`${table.scope} = 'workspace' or ${table.repositoryId} is not null`,
    ),
    check(
      "knowledge_source_validity_check",
      sql`${table.sourceValidity} in ('unknown', 'valid', 'stale', 'invalid')`,
    ),
    check("knowledge_current_revision_check", sql`${table.currentRevision} > 0`),
    check(
      "knowledge_source_window_check",
      sql`${table.sourceValidUntil} is null or ${table.sourceValidFrom} is null or ${table.sourceValidUntil} >= ${table.sourceValidFrom}`,
    ),
  ],
);

/**
 * Every content change is represented by a new row. There is intentionally no
 * updatedAt column: revisions and their provenance are append-only records.
 */
export const knowledgeRevision = pgTable(
  "knowledge_revision",
  {
    id: text("id").primaryKey(),
    knowledgeId: text("knowledge_id")
      .notNull()
      .references(() => knowledge.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "restrict" }),
    revision: integer("revision").notNull(),
    scope: text("scope").$type<KnowledgeScope>().notNull(),
    repositoryId: text("repository_id"),
    kind: text("kind").$type<KnowledgeKind>().notNull(),
    status: text("status").$type<KnowledgeStatus>().notNull(),
    title: text("title").notNull(),
    summary: text("summary"),
    content: jsonb("content").$type<KnowledgePayload>().notNull(),
    provenance: jsonb("provenance").$type<KnowledgeProvenance>().notNull().default({}),
    incompatible: boolean("incompatible").notNull().default(false),
    sourceDigest: text("source_digest").notNull(),
    sourceRef: text("source_ref"),
    sourceValidity: text("source_validity")
      .$type<KnowledgeSourceValidity>()
      .notNull()
      .default("unknown"),
    sourceObservedAt: timestamp("source_observed_at", { withTimezone: true }),
    sourceValidFrom: timestamp("source_valid_from", { withTimezone: true }),
    sourceValidUntil: timestamp("source_valid_until", { withTimezone: true }),
    sourceCheckedAt: timestamp("source_checked_at", { withTimezone: true }),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("knowledge_revision_knowledge_revision_unique").on(
      table.knowledgeId,
      table.revision,
    ),
    index("knowledge_revision_workspace_idx").on(table.workspaceId),
    index("knowledge_revision_knowledge_idx").on(table.knowledgeId),
    check("knowledge_revision_number_check", sql`${table.revision} > 0`),
    check(
      "knowledge_revision_kind_check",
      sql`${table.kind} in ('fact', 'decision', 'runbook', 'entity')`,
    ),
    check(
      "knowledge_revision_status_check",
      sql`${table.status} in ('provisional', 'verified', 'needs_revalidation', 'disputed', 'superseded', 'reverted', 'legacy')`,
    ),
    check("knowledge_revision_scope_check", sql`${table.scope} in ('workspace', 'repository')`),
    check(
      "knowledge_revision_repository_scope_check",
      sql`${table.scope} = 'workspace' or ${table.repositoryId} is not null`,
    ),
    check(
      "knowledge_revision_source_validity_check",
      sql`${table.sourceValidity} in ('unknown', 'valid', 'stale', 'invalid')`,
    ),
    check(
      "knowledge_revision_source_window_check",
      sql`${table.sourceValidUntil} is null or ${table.sourceValidFrom} is null or ${table.sourceValidUntil} >= ${table.sourceValidFrom}`,
    ),
  ],
);

/** Append-only evidence/provenance records attached to a specific revision. */
export const knowledgeEvidence = pgTable(
  "knowledge_evidence",
  {
    id: text("id").primaryKey(),
    knowledgeId: text("knowledge_id")
      .notNull()
      .references(() => knowledge.id, { onDelete: "cascade" }),
    revisionId: text("revision_id")
      .notNull()
      .references(() => knowledgeRevision.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "restrict" }),
    type: text("type").$type<KnowledgeEvidenceType>().notNull(),
    sourceRef: text("source_ref").notNull(),
    sourceDigest: text("source_digest").notNull(),
    sourceValidity: text("source_validity")
      .$type<KnowledgeSourceValidity>()
      .notNull()
      .default("unknown"),
    observedAt: timestamp("observed_at", { withTimezone: true }),
    validUntil: timestamp("valid_until", { withTimezone: true }),
    details: jsonb("details").$type<KnowledgePayload>().notNull().default({}),
    provenance: jsonb("provenance").$type<KnowledgeProvenance>().notNull().default({}),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("knowledge_evidence_knowledge_idx").on(table.knowledgeId),
    index("knowledge_evidence_revision_idx").on(table.revisionId),
    index("knowledge_evidence_workspace_idx").on(table.workspaceId),
    check(
      "knowledge_evidence_type_check",
      sql`${table.type} in ('observation', 'verification', 'source', 'user_report', 'automated_check')`,
    ),
    check(
      "knowledge_evidence_source_validity_check",
      sql`${table.sourceValidity} in ('unknown', 'valid', 'stale', 'invalid')`,
    ),
  ],
);

/** Append-only evidence of an installation applying a knowledge revision. */
export const knowledgeUse = pgTable(
  "knowledge_use",
  {
    id: text("id").primaryKey(),
    knowledgeId: text("knowledge_id")
      .notNull()
      .references(() => knowledge.id, { onDelete: "cascade" }),
    revisionId: text("revision_id").references(() => knowledgeRevision.id, {
      onDelete: "set null",
    }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "restrict" }),
    installationId: text("installation_id").notNull(),
    episodeId: text("episode_id"),
    outcome: text("outcome").$type<KnowledgeUseOutcome>().notNull(),
    verificationLevel: text("verification_level")
      .$type<"high" | "medium">()
      .notNull()
      .default("medium"),
    appliedSummary: text("applied_summary"),
    verificationEvidence: text("verification_evidence"),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("knowledge_use_knowledge_idx").on(table.knowledgeId),
    index("knowledge_use_revision_idx").on(table.revisionId),
    index("knowledge_use_workspace_idx").on(table.workspaceId),
    index("knowledge_use_installation_idx").on(table.knowledgeId, table.installationId),
    check(
      "knowledge_use_outcome_check",
      sql`${table.outcome} in ('decisive', 'partial', 'ineffective')`,
    ),
    check(
      "knowledge_use_verification_level_check",
      sql`${table.verificationLevel} in ('high', 'medium')`,
    ),
  ],
);

/** Append-only evidence that a knowledge item conflicts with an environment. */
export const knowledgeConflict = pgTable(
  "knowledge_conflict",
  {
    id: text("id").primaryKey(),
    knowledgeId: text("knowledge_id")
      .notNull()
      .references(() => knowledge.id, { onDelete: "cascade" }),
    revisionId: text("revision_id").references(() => knowledgeRevision.id, {
      onDelete: "set null",
    }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "restrict" }),
    installationId: text("installation_id").notNull(),
    episodeId: text("episode_id"),
    reason: text("reason"),
    evidence: text("evidence"),
    incompatible: boolean("incompatible").notNull().default(true),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("knowledge_conflict_knowledge_idx").on(table.knowledgeId),
    index("knowledge_conflict_revision_idx").on(table.revisionId),
    index("knowledge_conflict_workspace_idx").on(table.workspaceId),
  ],
);

/** Immutable, typed relationships between private knowledge envelopes. */
export const knowledgeLink = pgTable(
  "knowledge_link",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "restrict" }),
    fromKnowledgeId: text("from_knowledge_id")
      .notNull()
      .references(() => knowledge.id, { onDelete: "cascade" }),
    toKnowledgeId: text("to_knowledge_id")
      .notNull()
      .references(() => knowledge.id, { onDelete: "cascade" }),
    linkType: text("link_type").$type<KnowledgeLinkType>().notNull(),
    evidence: text("evidence"),
    provenance: jsonb("provenance").$type<KnowledgeProvenance>().notNull().default({}),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("knowledge_link_unique").on(
      table.workspaceId,
      table.fromKnowledgeId,
      table.toKnowledgeId,
      table.linkType,
    ),
    index("knowledge_link_workspace_idx").on(table.workspaceId),
    index("knowledge_link_from_idx").on(table.fromKnowledgeId),
    index("knowledge_link_to_idx").on(table.toKnowledgeId),
    check(
      "knowledge_link_type_check",
      sql`${table.linkType} in ('related_to', 'supports', 'contradicts', 'supersedes', 'reverts', 'derived_from', 'references', 'depends_on', 'adapts', 'conflicts_with')`,
    ),
    check("knowledge_link_not_self_check", sql`${table.fromKnowledgeId} <> ${table.toKnowledgeId}`),
  ],
);

export const knowledgeRelations = relations(knowledge, ({ one, many }) => ({
  workspace: one(workspace, {
    fields: [knowledge.workspaceId],
    references: [workspace.id],
  }),
  createdByUser: one(user, {
    fields: [knowledge.createdBy],
    references: [user.id],
  }),
  revisions: many(knowledgeRevision),
  evidence: many(knowledgeEvidence),
  uses: many(knowledgeUse),
  conflicts: many(knowledgeConflict),
  outgoingLinks: many(knowledgeLink, { relationName: "knowledgeLinkFrom" }),
  incomingLinks: many(knowledgeLink, { relationName: "knowledgeLinkTo" }),
}));

export const knowledgeRevisionRelations = relations(knowledgeRevision, ({ one, many }) => ({
  knowledge: one(knowledge, {
    fields: [knowledgeRevision.knowledgeId],
    references: [knowledge.id],
  }),
  workspace: one(workspace, {
    fields: [knowledgeRevision.workspaceId],
    references: [workspace.id],
  }),
  createdByUser: one(user, {
    fields: [knowledgeRevision.createdBy],
    references: [user.id],
  }),
  evidence: many(knowledgeEvidence),
}));

export const knowledgeEvidenceRelations = relations(knowledgeEvidence, ({ one }) => ({
  knowledge: one(knowledge, {
    fields: [knowledgeEvidence.knowledgeId],
    references: [knowledge.id],
  }),
  revision: one(knowledgeRevision, {
    fields: [knowledgeEvidence.revisionId],
    references: [knowledgeRevision.id],
  }),
  workspace: one(workspace, {
    fields: [knowledgeEvidence.workspaceId],
    references: [workspace.id],
  }),
  createdByUser: one(user, {
    fields: [knowledgeEvidence.createdBy],
    references: [user.id],
  }),
}));

export const knowledgeUseRelations = relations(knowledgeUse, ({ one }) => ({
  knowledge: one(knowledge, {
    fields: [knowledgeUse.knowledgeId],
    references: [knowledge.id],
  }),
  revision: one(knowledgeRevision, {
    fields: [knowledgeUse.revisionId],
    references: [knowledgeRevision.id],
  }),
  workspace: one(workspace, {
    fields: [knowledgeUse.workspaceId],
    references: [workspace.id],
  }),
  createdByUser: one(user, {
    fields: [knowledgeUse.createdBy],
    references: [user.id],
  }),
}));

export const knowledgeConflictRelations = relations(knowledgeConflict, ({ one }) => ({
  knowledge: one(knowledge, {
    fields: [knowledgeConflict.knowledgeId],
    references: [knowledge.id],
  }),
  revision: one(knowledgeRevision, {
    fields: [knowledgeConflict.revisionId],
    references: [knowledgeRevision.id],
  }),
  workspace: one(workspace, {
    fields: [knowledgeConflict.workspaceId],
    references: [workspace.id],
  }),
  createdByUser: one(user, {
    fields: [knowledgeConflict.createdBy],
    references: [user.id],
  }),
}));

export const knowledgeLinkRelations = relations(knowledgeLink, ({ one }) => ({
  workspace: one(workspace, {
    fields: [knowledgeLink.workspaceId],
    references: [workspace.id],
  }),
  fromKnowledge: one(knowledge, {
    fields: [knowledgeLink.fromKnowledgeId],
    references: [knowledge.id],
    relationName: "knowledgeLinkFrom",
  }),
  toKnowledge: one(knowledge, {
    fields: [knowledgeLink.toKnowledgeId],
    references: [knowledge.id],
    relationName: "knowledgeLinkTo",
  }),
  createdByUser: one(user, {
    fields: [knowledgeLink.createdBy],
    references: [user.id],
  }),
}));

/**
 * Operation idempotency ledger (plan §3.11): one row per processed mutation
 * operation. A replay with the same canonical payload hash returns the
 * stored result; the same operation ID with different content conflicts.
 */
export const knowledgeOperation = pgTable(
  "knowledge_operation",
  {
    id: text("id").primaryKey(),
    operationId: text("operation_id").notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "restrict" }),
    payloadHash: text("payload_hash").notNull(),
    resultJson: jsonb("result_json").notNull(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("knowledge_operation_unique").on(table.operationId, table.workspaceId),
    index("knowledge_operation_workspace_idx").on(table.workspaceId),
  ],
);

export const knowledgeOperationRelations = relations(knowledgeOperation, ({ one }) => ({
  workspace: one(workspace, {
    fields: [knowledgeOperation.workspaceId],
    references: [workspace.id],
  }),
  createdByUser: one(user, {
    fields: [knowledgeOperation.createdBy],
    references: [user.id],
  }),
}));
