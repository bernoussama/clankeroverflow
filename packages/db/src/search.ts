import { sql } from "drizzle-orm";

import type { getDb } from "./index";
import type * as schema from "./schema";

type Database = ReturnType<typeof getDb>;
export type SearchSolution = Omit<typeof schema.solution.$inferSelect, "updatedAt"> & {
  whyMatched: string;
};
export type HostedKeywordStrategy = "exact" | "tiered";

/** Must match solution_search_vector_unicode_idx exactly. */
const SEARCH_TEXT = sql`lower(
  coalesce("problem", '') || ' ' || coalesce("solution", '') || ' ' || coalesce("tags", '')
)`;
const TEXT_VECTOR = sql`to_tsvector('simple', ${SEARCH_TEXT})`;

/** Must match solution_search_trgm_unicode_idx exactly. */
const TRIGRAM_TEXT = SEARCH_TEXT;

function exactQueryText(query: string) {
  return query.replace(/(^|\s)-+(?=\S)/gu, "$1").trim();
}

function relaxedQueryText(query: string) {
  const terms = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
  return [...new Set(terms.map((term) => term.toLowerCase()))]
    .map((term) => `${term}:*`)
    .join(" | ");
}

function isMissingPgTrgm(error: unknown): boolean {
  let current = error;
  while (current instanceof Error) {
    const message = current.message.toLowerCase();
    if (
      message.includes("pg_trgm") ||
      message.includes("gin_trgm_ops") ||
      message.includes("word_similarity") ||
      message.includes("<%")
    ) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

export async function searchSolutions(
  db: Database,
  input: {
    query: string;
    limit: number;
    strategy?: HostedKeywordStrategy;
    workspaceId?: string;
    repositoryId?: string | null;
    repository?: string | null;
    includeLegacy?: boolean;
  },
): Promise<SearchSolution[]> {
  const exactText = exactQueryText(input.query);
  const relaxedText = relaxedQueryText(input.query);
  if (!exactText || !relaxedText) return [];

  const strategy = input.strategy ?? "exact";
  const strictQuery = sql`websearch_to_tsquery('simple', ${exactText})`;
  const relaxedQuery = sql`to_tsquery('simple', ${relaxedText})`;
  const candidateQuery = strategy === "exact" ? strictQuery : relaxedQuery;
  const normalized = exactText.toLowerCase();
  const candidatePredicate =
    strategy === "exact"
      ? sql`${TEXT_VECTOR} @@ ${strictQuery}`
      : sql`${TEXT_VECTOR} @@ ${relaxedQuery} OR word_similarity(${normalized}, ${TRIGRAM_TEXT}) >= 0.35`;
  const workspaceId = input.workspaceId ?? "default";
  const repositoryId = input.repositoryId ?? input.repository ?? null;
  const scopePredicate = repositoryId
    ? sql`("scope" = 'workspace' OR ("scope" = 'repository' AND ("repository_id" = ${repositoryId} OR "repository" = ${repositoryId})))`
    : sql`"scope" = 'workspace'`;
  const visiblePredicate = input.includeLegacy
    ? sql`"status" IN ('verified', 'provisional', 'legacy') AND "incompatible" = false`
    : sql`"status" IN ('verified', 'provisional') AND "incompatible" = false`;
  const rankPredicate = repositoryId
    ? sql`CASE
        WHEN "scope" = 'repository' AND "status" = 'verified' THEN 0
        WHEN "scope" = 'repository' AND "status" = 'provisional' THEN 1
        WHEN "scope" = 'workspace' AND "status" = 'verified' THEN 2
        WHEN "scope" = 'workspace' AND "status" = 'provisional' THEN 3
        ELSE 4
      END`
    : sql`CASE
        WHEN "status" = 'verified' THEN 0
        WHEN "status" = 'provisional' THEN 1
        ELSE 2
      END`;
  const whyMatched =
    strategy === "exact"
      ? sql<string>`CASE WHEN ${TEXT_VECTOR} @@ ${strictQuery} THEN 'keyword exact match' ELSE 'keyword match' END`
      : sql<string>`CASE WHEN ${TEXT_VECTOR} @@ ${strictQuery} THEN 'keyword exact match' ELSE 'keyword tiered match' END`;
  const similarityOrder =
    strategy === "tiered"
      ? sql`word_similarity(${normalized}, ${TRIGRAM_TEXT})`
      : sql`(NULL::real)`;

  try {
    const { rows } = await db.execute<SearchSolution>(sql`
      SELECT "id", "workspace_id" AS "workspaceId", "scope", "repository_id" AS "repositoryId", "repository", "status", "incompatible",
             "installation_id" AS "installationId", "problem", "root_cause" AS "rootCause", "solution",
             "verification", "fingerprints", "framework", "runtime", "package_manager" AS "packageManager",
             "package_name" AS "packageName", "package_context" AS "packageContext",
             "dependency_context" AS "dependencyContext", "confidence", "episode_evidence_ids" AS "episodeEvidenceIds", "tags",
             "user_id" AS "userId", "score", "created_at" AS "createdAt",
             ${whyMatched} AS "whyMatched"
      FROM "solution"
      WHERE "workspace_id" = ${workspaceId}
        AND ${scopePredicate}
        AND ${visiblePredicate}
        AND (${candidatePredicate})
      ORDER BY
        ${rankPredicate},
        CASE WHEN ${TEXT_VECTOR} @@ ${strictQuery} THEN 0 ELSE 1 END,
        ts_rank(${TEXT_VECTOR}, ${candidateQuery}) DESC,
        ${similarityOrder} DESC,
        "score" DESC,
        "created_at" DESC
      LIMIT ${input.limit}
    `);
    return rows;
  } catch (error) {
    if (!isMissingPgTrgm(error)) throw error;

    const { rows } = await db.execute<SearchSolution>(sql`
      SELECT "id", "workspace_id" AS "workspaceId", "scope", "repository_id" AS "repositoryId", "repository", "status", "incompatible",
             "installation_id" AS "installationId", "problem", "root_cause" AS "rootCause", "solution",
             "verification", "fingerprints", "framework", "runtime", "package_manager" AS "packageManager",
             "package_name" AS "packageName", "package_context" AS "packageContext",
             "dependency_context" AS "dependencyContext", "confidence", "episode_evidence_ids" AS "episodeEvidenceIds", "tags",
             "user_id" AS "userId", "score", "created_at" AS "createdAt",
             ${whyMatched} AS "whyMatched"
      FROM "solution"
      WHERE "workspace_id" = ${workspaceId}
        AND ${scopePredicate}
        AND ${visiblePredicate}
        AND (${TEXT_VECTOR} @@ ${candidateQuery})
      ORDER BY
        ${rankPredicate},
        CASE WHEN ${TEXT_VECTOR} @@ ${strictQuery} THEN 0 ELSE 1 END,
        ts_rank(${TEXT_VECTOR}, ${candidateQuery}) DESC,
        "score" DESC,
        "created_at" DESC
      LIMIT ${input.limit}
    `);
    return rows;
  }
}
