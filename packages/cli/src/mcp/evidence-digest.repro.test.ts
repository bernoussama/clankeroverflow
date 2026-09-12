import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { LocalKnowledgeBackend } from "./knowledge";

/**
 * Phase 0 defect reproduction for evidence digests.
 *
 * The knowledge API contract says a digest is computed by the collector over
 * a canonical excerpt — the model may reference evidence, never assert a
 * digest value. Today every client-supplied digest is stored verbatim, so a
 * model can fabricate one. This uses `test.fails`: the body asserts the
 * *correct* behavior (unverifiable digests are rejected). When the Phase 1
 * evidence ledger lands, flip this back to plain `test`.
 */
describe("evidence digest defect reproductions", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });

  test.fails("REPRO forged digest: a sourceDigest with no collected evidence is rejected", () => {
    const directory = mkdtempSync(join(tmpdir(), "clanker-digest-repro-"));
    directories.push(directory);
    const local = new LocalKnowledgeBackend({
      dbPath: join(directory, "knowledge.sqlite"),
      workspaceId: "team-a",
    });

    try {
      // The model asserts a digest for content it never presented as
      // evidence. With a collector-computed digest this must be rejected;
      // today it is stored verbatim.
      expect(() =>
        local.remember({
          kind: "fact",
          title: "The runner caches pnpm store",
          content: { claim: "pnpm store is warm" },
          sourceDigest: "sha256:fabricated-by-the-model",
        }),
      ).toThrow(/digest/i);
    } finally {
      local.close();
    }
  });
});
