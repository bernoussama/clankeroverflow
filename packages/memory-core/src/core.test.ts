import { describe, expect, test } from "vitest";

import {
  EvidenceError,
  canonicalExcerpt,
  excerptDigest,
  resolveEvidence,
  validateBody,
  type EvidenceEvent,
} from "./evidence";
import { isRetrievable, isStale, lifecycleForStatus, transitionFor } from "./kinds";
import { recommend } from "./recommendation";
import { exactIdentifiers, postgresTsQueryText, queryTerms, sqliteMatchQuery } from "./query";

describe("kinds and lifecycle", () => {
  test("storage statuses map to lifecycle and evidence dimensions", () => {
    expect(lifecycleForStatus("verified")).toBe("active");
    expect(lifecycleForStatus("reverted")).toBe("superseded");
    expect(lifecycleForStatus("retracted")).toBe("retracted");
  });

  test("contradiction disputes; changed source never falsifies", () => {
    expect(transitionFor("verified", { type: "conflict" })).toBe("disputed");
    expect(transitionFor("verified", { type: "source_changed" })).toBe("needs_revalidation");
    expect(transitionFor("disputed", { type: "source_changed" })).toBe("disputed");
    expect(transitionFor("disputed", { type: "verified_independently" })).toBe("disputed");
    expect(transitionFor("provisional", { type: "revise" })).toBe("provisional");
  });

  test("retrieval excludes deleted and terminal states", () => {
    expect(isRetrievable({ deletedAt: null, status: "verified" })).toBe(true);
    expect(isRetrievable({ deletedAt: new Date(), status: "verified" })).toBe(false);
    expect(isRetrievable({ deletedAt: null, status: "superseded" })).toBe(false);
    expect(isRetrievable({ deletedAt: null, status: "retracted" })).toBe(false);
  });

  test("freshness treats an elapsed validity window as stale", () => {
    expect(isStale({ sourceValidity: "valid", sourceValidUntil: null })).toBe(false);
    expect(
      isStale(
        { sourceValidity: "valid", sourceValidUntil: "2026-01-01T00:00:00Z" },
        new Date("2026-09-13T00:00:00Z"),
      ),
    ).toBe(true);
    expect(isStale({ sourceValidity: "invalid", sourceValidUntil: null })).toBe(true);
  });
});

describe("recommendation", () => {
  test("blocked beats supported for every terminal state", () => {
    expect(recommend({ status: "disputed", sourceValidity: "valid" })).toMatchObject({
      decision: "blocked",
      reasonCode: "disputed_conflict",
    });
    expect(recommend({ status: "superseded", sourceValidity: "valid" }).decision).toBe("blocked");
    expect(recommend({ status: "retracted", sourceValidity: "valid" }).decision).toBe("blocked");
    expect(
      recommend({ status: "verified", sourceValidity: "valid", incompatible: true }).decision,
    ).toBe("blocked");
  });

  test("stale sources block even when verified", () => {
    expect(
      recommend({
        status: "verified",
        sourceValidity: "valid",
        sourceValidUntil: "2026-01-01T00:00:00Z",
        now: new Date("2026-09-13T00:00:00Z"),
      }).decision,
    ).toBe("blocked");
    expect(recommend({ status: "verified", sourceValidity: "valid" })).toMatchObject({
      decision: "supported",
      reasonCode: "verified_independent_use",
    });
    expect(recommend({ status: "provisional", sourceValidity: "unknown" })).toMatchObject({
      decision: "candidate",
      reasonCode: "provisional_pending_evidence",
    });
  });
});

describe("evidence", () => {
  const event: EvidenceEvent = {
    id: "evt-12345678",
    adapter: "codex",
    sessionId: "session-1",
    turn: 3,
    eventType: "command",
    repositoryId: "repo-a",
    sourceRef: "shell:pnpm test",
    excerpt: "EADDRINUSE: address already in use 127.0.0.1:8080",
    truncated: false,
    exitStatus: "1",
    createdAt: "2026-09-13T00:00:00Z",
  };

  test("digests are stable over the canonical excerpt and sensitive to content", () => {
    expect(excerptDigest(event.excerpt)).toBe(excerptDigest(`${event.excerpt}\n\n`));
    expect(excerptDigest(event.excerpt)).not.toBe(excerptDigest(`${event.excerpt} `));
    expect(excerptDigest(event.excerpt)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(canonicalExcerpt("a\u0007b")).toBe("a b");
  });

  test("resolveEvidence rejects unknown, wrong-session, and truncated evidence", () => {
    const lookup = (id: string) => (id === event.id ? event : undefined);
    expect(resolveEvidence([event.id], { sessionId: "session-1" }, lookup)).toEqual([
      { evidenceId: event.id, digest: excerptDigest(event.excerpt), truncated: false },
    ]);
    expect(() => resolveEvidence(["evt-missing0"], { sessionId: "session-1" }, lookup)).toThrow(
      EvidenceError,
    );
    expect(() => resolveEvidence([event.id], { sessionId: "session-2" }, lookup)).toThrow(
      /another session/,
    );
    expect(() =>
      resolveEvidence([event.id], { sessionId: "session-1" }, () => ({
        ...event,
        truncated: true,
      })),
    ).toThrow(/truncated/);
  });

  test("bodies over the envelope are rejected", () => {
    expect(() => validateBody("x")).not.toThrow();
    expect(() => validateBody("y".repeat(9 * 1024))).toThrow(EvidenceError);
  });
});

describe("query normalization", () => {
  test("terms are Unicode-aware and syntax-free", () => {
    expect(queryTerms("EADDRINUSE: port в CI!!").terms).toEqual(["EADDRINUSE", "port", "в", "CI"]);
    expect(sqliteMatchQuery('a" OR b; DROP --')).toBe('"a" "OR" "b" "DROP"');
    expect(postgresTsQueryText("error EADDRINUSE")).toBe("error & EADDRINUSE");
    expect(sqliteMatchQuery("  -- ")).toBeUndefined();
    expect(exactIdentifiers("TS2307 error with eaddrinuse-ci EADDRINUSE_TWICE")).toEqual([
      "TS2307",
      "EADDRINUSE_TWICE",
    ]);
  });
});
