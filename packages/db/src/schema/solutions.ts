import { relations, sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { user } from "./auth";
import { workspace } from "./workspaces";

export const SOLUTION_STATUSES = [
  "provisional",
  "verified",
  "needs_revalidation",
  "disputed",
  "superseded",
  "reverted",
  "legacy",
] as const;
export type SolutionStatus = (typeof SOLUTION_STATUSES)[number];

export const SOLUTION_SCOPES = ["repository", "workspace"] as const;
export type SolutionScope = (typeof SOLUTION_SCOPES)[number];

export const SOLUTION_USE_OUTCOMES = ["decisive", "partial", "ineffective"] as const;
export type SolutionUseOutcome = (typeof SOLUTION_USE_OUTCOMES)[number];

export const solution = pgTable(
  "solution",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .default("default")
      .references(() => workspace.id, { onDelete: "restrict" }),
    scope: text("scope").$type<SolutionScope>().notNull().default("workspace"),
    repositoryId: text("repository_id"),
    // `repository` remains as a compatibility alias for older clients.
    repository: text("repository"),
    status: text("status").$type<SolutionStatus>().notNull().default("legacy"),
    incompatible: boolean("incompatible").notNull().default(false),
    installationId: text("installation_id"),
    problem: text("problem").notNull(),
    rootCause: text("root_cause"),
    solution: text("solution").notNull(),
    verification: text("verification"),
    fingerprints: text("fingerprints"),
    framework: text("framework"),
    runtime: text("runtime"),
    packageManager: text("package_manager"),
    packageName: text("package_name"),
    packageContext: text("package_context"),
    dependencyContext: text("dependency_context"),
    confidence: text("confidence").$type<"high" | "medium">(),
    episodeEvidenceIds: text("episode_evidence_ids"),
    tags: text("tags"), // Stored as comma-separated or JSON string
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }), // Nullable for anonymous
    score: integer("score").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("solution_workspaceId_idx").on(table.workspaceId),
    index("solution_workspace_status_idx").on(table.workspaceId, table.status),
    index("solution_workspace_repository_idx").on(table.workspaceId, table.repositoryId),
    index("solution_userId_idx").on(table.userId),
    check("solution_scope_check", sql`${table.scope} in ('repository', 'workspace')`),
    check(
      "solution_status_check",
      sql`${table.status} in ('provisional', 'verified', 'needs_revalidation', 'disputed', 'superseded', 'reverted', 'legacy')`,
    ),
  ],
);

/**
 * Every content change is represented by a new revision. The solution row is
 * a compact, searchable current header and is never updated with new content.
 */
export const solutionRevision = pgTable(
  "solution_revision",
  {
    id: text("id").primaryKey(),
    solutionId: text("solution_id")
      .notNull()
      .references(() => solution.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "restrict" }),
    revision: integer("revision").notNull(),
    problem: text("problem").notNull(),
    rootCause: text("root_cause"),
    solution: text("solution").notNull(),
    verification: text("verification"),
    fingerprints: text("fingerprints"),
    framework: text("framework"),
    runtime: text("runtime"),
    packageManager: text("package_manager"),
    packageName: text("package_name"),
    packageContext: text("package_context"),
    dependencyContext: text("dependency_context"),
    confidence: text("confidence").$type<"high" | "medium">(),
    episodeEvidenceIds: text("episode_evidence_ids"),
    repositoryId: text("repository_id"),
    scope: text("scope").$type<SolutionScope>().notNull().default("workspace"),
    tags: text("tags"),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    installationId: text("installation_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("solution_revision_solution_revision_unique").on(table.solutionId, table.revision),
    index("solution_revision_workspace_idx").on(table.workspaceId),
    index("solution_revision_solution_idx").on(table.solutionId),
  ],
);

/** Append-only evidence of an installation applying a solution. */
export const solutionUse = pgTable(
  "solution_use",
  {
    id: text("id").primaryKey(),
    solutionId: text("solution_id")
      .notNull()
      .references(() => solution.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "restrict" }),
    installationId: text("installation_id").notNull(),
    outcome: text("outcome").$type<SolutionUseOutcome>().notNull(),
    verificationLevel: text("verification_level")
      .$type<"high" | "medium">()
      .notNull()
      .default("medium"),
    episodeId: text("episode_id"),
    appliedSummary: text("applied_summary"),
    verificationEvidence: text("verification_evidence"),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("solution_use_solution_idx").on(table.solutionId),
    index("solution_use_workspace_idx").on(table.workspaceId),
    check(
      "solution_use_outcome_check",
      sql`${table.outcome} in ('decisive', 'partial', 'ineffective')`,
    ),
    check(
      "solution_use_verification_level_check",
      sql`${table.verificationLevel} in ('high', 'medium')`,
    ),
  ],
);

/** Append-only evidence that a solution conflicts with a real environment. */
export const solutionConflict = pgTable(
  "solution_conflict",
  {
    id: text("id").primaryKey(),
    solutionId: text("solution_id")
      .notNull()
      .references(() => solution.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "restrict" }),
    installationId: text("installation_id").notNull(),
    episodeId: text("episode_id"),
    reason: text("reason"),
    evidence: text("evidence"),
    incompatible: boolean("incompatible").notNull().default(true),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("solution_conflict_solution_idx").on(table.solutionId),
    index("solution_conflict_workspace_idx").on(table.workspaceId),
  ],
);

export const solutionVote = pgTable(
  "solution_vote",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    solutionId: text("solution_id")
      .notNull()
      .references(() => solution.id, { onDelete: "cascade" }),
    isUpvote: boolean("is_upvote").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.solutionId] }),
    index("solutionVote_solutionId_idx").on(table.solutionId),
  ],
);

export const solutionRelations = relations(solution, ({ one, many }) => ({
  workspace: one(workspace, {
    fields: [solution.workspaceId],
    references: [workspace.id],
  }),
  user: one(user, {
    fields: [solution.userId],
    references: [user.id],
  }),
  votes: many(solutionVote),
  revisions: many(solutionRevision),
  uses: many(solutionUse),
  conflicts: many(solutionConflict),
}));

export const solutionRevisionRelations = relations(solutionRevision, ({ one }) => ({
  solution: one(solution, {
    fields: [solutionRevision.solutionId],
    references: [solution.id],
  }),
  workspace: one(workspace, {
    fields: [solutionRevision.workspaceId],
    references: [workspace.id],
  }),
  user: one(user, {
    fields: [solutionRevision.userId],
    references: [user.id],
  }),
}));

export const solutionUseRelations = relations(solutionUse, ({ one }) => ({
  solution: one(solution, {
    fields: [solutionUse.solutionId],
    references: [solution.id],
  }),
  workspace: one(workspace, {
    fields: [solutionUse.workspaceId],
    references: [workspace.id],
  }),
  user: one(user, {
    fields: [solutionUse.userId],
    references: [user.id],
  }),
}));

export const solutionConflictRelations = relations(solutionConflict, ({ one }) => ({
  solution: one(solution, {
    fields: [solutionConflict.solutionId],
    references: [solution.id],
  }),
  workspace: one(workspace, {
    fields: [solutionConflict.workspaceId],
    references: [workspace.id],
  }),
  user: one(user, {
    fields: [solutionConflict.userId],
    references: [user.id],
  }),
}));

export const solutionVoteRelations = relations(solutionVote, ({ one }) => ({
  user: one(user, {
    fields: [solutionVote.userId],
    references: [user.id],
  }),
  solution: one(solution, {
    fields: [solutionVote.solutionId],
    references: [solution.id],
  }),
}));
