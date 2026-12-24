import { isStale, lifecycleForStatus, type MemoryKind, type StorageStatus } from "./kinds";

/**
 * The single source of reuse recommendations (plan §3.7).
 *
 * Routers and backends stop redefining "verified", "conflicting", or "safe
 * to reuse": they render this decision. `supported` maps to the hosted
 * "reuse", `candidate` to "provisional/candidate", `blocked` to "abstain/
 * avoid".
 */

export const RECOMMENDATION_DECISIONS = ["supported", "candidate", "blocked"] as const;
export type RecommendationDecision = (typeof RECOMMENDATION_DECISIONS)[number];

export const RECOMMENDATION_REASON_CODES = [
  "verified_independent_use",
  "provisional_pending_evidence",
  "disputed_conflict",
  "superseded_by_newer",
  "needs_revalidation_stale_source",
  "retracted_by_owner",
  "legacy_unverified",
  "incompatible_environment",
] as const;
export type RecommendationReasonCode = (typeof RECOMMENDATION_REASON_CODES)[number];

export type RecommendationInput = {
  status: StorageStatus;
  sourceValidity: "unknown" | "valid" | "stale" | "invalid";
  sourceValidUntil?: Date | string | null;
  incompatible?: boolean;
  now?: Date;
};

export type Recommendation = {
  decision: RecommendationDecision;
  reasonCode: RecommendationReasonCode;
  kind: MemoryKind | "unknown";
};

export function recommendReuse(input: RecommendationInput): RecommendationDecision {
  if (input.incompatible) return "blocked";
  const lifecycle = lifecycleForStatus(input.status);
  if (lifecycle === "disputed" || lifecycle === "retracted" || lifecycle === "superseded") {
    return "blocked";
  }
  if (
    isStale(
      { sourceValidity: input.sourceValidity, sourceValidUntil: input.sourceValidUntil ?? null },
      input.now,
    )
  ) {
    return "blocked";
  }
  if (input.status === "verified") return "supported";
  if (input.status === "legacy") return "candidate";
  return "candidate";
}

export function recommend(
  input: RecommendationInput & { kind?: MemoryKind | "unknown" },
): Recommendation {
  const decision = recommendReuse(input);
  const reasonCode: RecommendationReasonCode = (() => {
    if (input.incompatible) return "incompatible_environment";
    const lifecycle = lifecycleForStatus(input.status);
    switch (lifecycle) {
      case "disputed":
        return "disputed_conflict";
      case "superseded":
        return "superseded_by_newer";
      case "retracted":
        return "retracted_by_owner";
      case "legacy":
        return "legacy_unverified";
      case "needs_revalidation":
        return "needs_revalidation_stale_source";
      case "active":
        return input.status === "verified"
          ? "verified_independent_use"
          : "provisional_pending_evidence";
    }
  })();
  return { decision, reasonCode, kind: input.kind ?? "unknown" };
}

/**
 * Reason a query matched, rendered the same way by every backend (plan
 * §3.7 "match reason").
 */
export const MATCH_REASONS = ["title", "summary", "content", "identifier", "alias"] as const;
export type MatchReason = (typeof MATCH_REASONS)[number];
