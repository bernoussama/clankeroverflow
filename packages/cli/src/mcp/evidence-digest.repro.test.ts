import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { excerptDigest } from "@clankeroverflow/memory-core";

import { LocalKnowledgeBackend } from "./knowledge";

/**
 * Phase 1 flipped this repro into a passing test: evidence digests are
 * computed by the collector, so a capture whose claimed digest contradicts
 * its referenced evidence — or that cites evidence which does not exist —
 * is rejected.
 */
describe("evidence digest defect reproduction", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });

  test("a sourceDigest with no collected evidence backing it is rejected", async () => {
    const directory = mkdtempSync(join(tmpdir(), "clanker-digest-repro-"));
    directories.push(directory);
    const local = new LocalKnowledgeBackend({
      dbPath: join(directory, "knowledge.sqlite"),
      workspaceId: "team-a",
    });

    try {
      const event = local.ledger.record({
        adapter: "codex",
        sessionId: "session-1",
        eventType: "command",
        sourceRef: "shell:node test.mjs",
        excerpt: "verification passed",
      });

      // The model fabricates a digest and cites the evidence: rejected.
      await expect(
        local.remember({
          kind: "fact",
          title: "Forged",
          content: {},
          sourceDigest: "sha256:fabricated-by-the-model",
          evidenceRefs: [event.id],
          sessionId: "session-1",
        }),
      ).rejects.toThrow(/contradicts collected evidence/);

      // Unknown evidence references are rejected outright.
      await expect(
        local.remember({
          kind: "fact",
          title: "Unknown evidence",
          content: {},
          sourceDigest: "sha256:x",
          evidenceRefs: ["evt_does_not_exist"],
          sessionId: "session-1",
        }),
      ).rejects.toThrow(/Unknown evidence/);

      // The collector-computed digest itself is accepted.
      await expect(
        local.remember({
          kind: "fact",
          title: "Honest",
          content: {},
          sourceDigest: excerptDigest("verification passed"),
          evidenceRefs: [event.id],
          sessionId: "session-1",
        }),
      ).resolves.toMatchObject({ status: "provisional" });
    } finally {
      local.close();
    }
  });
});
