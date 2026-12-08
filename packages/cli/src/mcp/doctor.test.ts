import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { gatherKnowledgeDoctor } from "./doctor";

describe("clanker doctor", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });

  test("reports evidence capability, outbox, and integration state deterministically", async () => {
    const directory = mkdtempSync(join(tmpdir(), "clanker-doctor-"));
    directories.push(directory);
    const report = await gatherKnowledgeDoctor({
      localDbPath: join(directory, "knowledge.sqlite"),
    });

    expect(report.checks.map((check) => check.name)).toEqual(
      expect.arrayContaining([
        "cli version",
        "mode",
        "workspace",
        "evidence ledger",
        "outbox",
        "fix migration",
        "codex integration",
        "opencode integration",
      ]),
    );
    const evidence = report.checks.find((check) => check.name === "evidence ledger");
    expect(evidence?.ok).toBe(true);
    const outbox = report.checks.find((check) => check.name === "outbox");
    expect(outbox?.ok).toBe(true);

    const formatted = JSON.stringify(report);
    expect(formatted).toContain("localDbPath");
  });
});
