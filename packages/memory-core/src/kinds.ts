/**
 * Memory kinds and the separated status dimensions (plan §3.2, §3.3).
 *
 * Publication, lifecycle, evidence, applicability, and freshness are
 * independent dimensions. Storage enums may keep legacy values; effective
 * behavior is derived here so every backend agrees on what "verified",
 * "disputed", or "safe to reuse" means.
 */

export const MEMORY_KINDS = ["fix", "fact", "decision"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

/** Storage-level knowledge kinds, including legacy values kept for compatibility. */
export const STORAGE_KINDS = [...MEMORY_KINDS, "runbook", "entity", "legacy_fix"] as const;
export type StorageKind = (typeof STORAGE_KINDS)[number];

/** Evidence dimension: how the content came to be known. */
export const EVIDENCE_LEVELS = ["asserted", "observed", "verified"] as const;
export type EvidenceLevel = (typeof EVIDENCE_LEVELS)[number];

/** Lifecycle dimension: contention and retraction state. */
export const LIFECYCLE_STATES = [
  "active",
  "disputed",
  "needs_revalidation",
  "superseded",
  "retracted",
  "legacy",
] as const;
export type LifecycleState = (typeof LIFECYCLE_STATES)[number];

/** Publication dimension: where the row stands relative to the team workspace. */
export const PUBLICATION_STATES = ["local", "queued", "accepted", "rejected"] as const;
export type PublicationState = (typeof PUBLICATION_STATES)[number];

/** Storage status enum values mapped into the lifecycle dimension. */
export const STORAGE_STATUSES = [
  "provisional",
  "verified",
  "needs_revalidation",
  "disputed",
  "superseded",
  "reverted",
  "retracted",
  "legacy",
] as const;
export type StorageStatus = (typeof STORAGE_STATUSES)[number];

export function lifecycleForStatus(status: StorageStatus): LifecycleState {
  switch (status) {
    case "verified":
    case "provisional":
      return "active";
    case "needs_revalidation":
      return "needs_revalidation";
    case "disputed":
      return "disputed";
    case "superseded":
    case "reverted":
      return "superseded";
    case "retracted":
      return "retracted";
    case "legacy":
      return "legacy";
  }
}

export function evidenceLevelFor(status: StorageStatus): EvidenceLevel {
  return status === "verified" ? "verified" : status === "legacy" ? "observed" : "asserted";
}

export type FreshnessInput = {
  sourceValidity: "unknown" | "valid" | "stale" | "invalid";
  sourceValidUntil: Date | string | null;
  now?: Date;
};

/** Freshness dimension: an open-ended `valid` source is not stale by itself. */
export function isStale(input: FreshnessInput, now: Date = new Date()): boolean {
  if (input.sourceValidity === "stale" || input.sourceValidity === "invalid") return true;
  if (input.sourceValidUntil == null) return false;
  const until =
    input.sourceValidUntil instanceof Date
      ? input.sourceValidUntil
      : new Date(input.sourceValidUntil);
  return until.getTime() < now.getTime();
}

/** A retracted or superseded item never reaches retrieval; deletion leaves only a tombstone. */
export function isRetrievable(input: {
  deletedAt: Date | string | null;
  status: StorageStatus;
}): boolean {
  if (input.deletedAt != null) return false;
  const lifecycle = lifecycleForStatus(input.status);
  return lifecycle === "active" || lifecycle === "needs_revalidation";
}

/**
 * Contradiction disputes the item; a changed source never falsifies it, it
 * only marks revalidation (plan §3.6).
 */
export function transitionFor(
  current: StorageStatus,
  event:
    | { type: "conflict" }
    | { type: "source_changed" }
    | { type: "verified_independently" }
    | { type: "revise" },
): StorageStatus {
  switch (event.type) {
    case "conflict":
      return "disputed";
    case "source_changed":
      return current === "disputed" ? current : "needs_revalidation";
    case "verified_independently":
      return current === "disputed" || current === "superseded" ? current : "verified";
    case "revise":
      return current === "disputed" ? "disputed" : "provisional";
  }
}
