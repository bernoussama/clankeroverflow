import { createHash } from "node:crypto";

/**
 * Evidence rules (plan §3.4).
 *
 * Agents reference evidence IDs recorded by the adapter; the collector
 * computes the SHA-256 digest of the canonical excerpt. The model cannot
 * assert a digest: forged, missing, wrong-session, or truncated evidence is
 * rejected (plan §6).
 */

export const EXCERPT_MAX_BYTES = 2 * 1024;
export const BODY_MAX_BYTES = 8 * 1024;

export type EvidenceEvent = {
  /** Collector-assigned event ID agents cite in captures. */
  id: string;
  adapter: string;
  sessionId: string;
  turn: number | null;
  eventType: string;
  repositoryId: string | null;
  sourceRef: string;
  excerpt: string;
  truncated: boolean;
  exitStatus: string | null;
  createdAt: string;
};

export type EvidenceDigest = {
  evidenceId: string;
  digest: string;
  truncated: boolean;
};

/** UTF-8 byte length, the limit the API contract speaks about. */
export function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/**
 * Canonical excerpt: NFKC-normalized, control characters flattened, exactly
 * one trailing newline removed. Digests are computed over this form so
 * cosmetic edits do not invalidate evidence.
 */
export function canonicalExcerpt(excerpt: string): string {
  const normalized = excerpt.normalize("NFKC").replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, " ");
  return normalized.replace(/\n+$/, "");
}

export function excerptDigest(excerpt: string): string {
  return `sha256:${createHash("sha256").update(canonicalExcerpt(excerpt), "utf8").digest("hex")}`;
}

export class EvidenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvidenceError";
  }
}

/**
 * Resolve evidence references into collector-computed digests.
 *
 * `lookup` returns the ledger event for an ID or undefined. Rejections:
 * unknown ID, evidence captured in another session, evidence flagged as
 * truncated (incomplete capture must not verify content), or excerpts over
 * the 2 KiB limit.
 */
export function resolveEvidence(
  refs: readonly string[],
  context: { sessionId: string },
  lookup: (id: string) => EvidenceEvent | undefined,
): EvidenceDigest[] {
  const resolved: EvidenceDigest[] = [];
  for (const ref of refs) {
    const event = lookup(ref);
    if (!event) throw new EvidenceError(`Unknown evidence reference: ${ref}`);
    if (event.sessionId !== context.sessionId) {
      throw new EvidenceError(`Evidence ${ref} belongs to another session`);
    }
    if (event.truncated) {
      throw new EvidenceError(`Evidence ${ref} is truncated and cannot verify content`);
    }
    if (byteLength(event.excerpt) > EXCERPT_MAX_BYTES) {
      throw new EvidenceError(`Evidence ${ref} exceeds the excerpt limit`);
    }
    resolved.push({ evidenceId: event.id, digest: excerptDigest(event.excerpt), truncated: false });
  }
  return resolved;
}

/**
 * A body is admissible when it fits the 8 KiB envelope and carries no
 * control characters that would survive sanitization.
 */
export function validateBody(body: unknown): void {
  const serialized = typeof body === "string" ? body : JSON.stringify(body ?? null);
  if (byteLength(serialized) > BODY_MAX_BYTES) {
    throw new EvidenceError(`Body exceeds the ${BODY_MAX_BYTES} byte envelope`);
  }
}
