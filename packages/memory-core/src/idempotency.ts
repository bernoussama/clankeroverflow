import { createHash } from "node:crypto";

/**
 * Operation idempotency rules (plan §3.11).
 *
 * Every mutation carries a client-generated operation ID plus a canonical
 * payload hash. Replaying the same ID with the same payload returns the
 * original result; the same ID with different content is a conflict.
 */

export const PAYLOAD_MAX_BYTES = 8 * 1024;

export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(",")}}`;
}

/** SHA-256 of the canonical payload — the digest stored beside an operation ID. */
export function payloadHash(payload: unknown): string {
  return createHash("sha256").update(canonicalize(payload)).digest("hex");
}

export type ReplayDecision =
  | { action: "replay" }
  | { action: "conflict"; expectedHash: string; actualHash: string }
  | { action: "process" };

/**
 * Decide what to do with a mutation whose operation ID already has a stored
 * payload hash. A byte-different (but canonically equal) payload replays;
 * a semantically different payload conflicts.
 */
export function decideReplay(
  stored: { hash: string } | undefined,
  incoming: unknown,
): ReplayDecision {
  if (!stored) return { action: "process" };
  const actual = payloadHash(incoming);
  return actual === stored.hash
    ? { action: "replay" }
    : { action: "conflict", expectedHash: stored.hash, actualHash: actual };
}

export function isOperationId(value: string): boolean {
  return value.length >= 8 && value.length <= 200 && /^[A-Za-z0-9._:-]+$/.test(value);
}
