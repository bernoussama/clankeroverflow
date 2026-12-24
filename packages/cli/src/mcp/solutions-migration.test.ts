import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { LocalKnowledgeBackend } from "./knowledge";
import { migrateSolutionsToKnowledge, pendingSolutionsMigrationCount } from "./solutions-migration";

describe("solutions to knowledge fix migration", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });

  function setup() {
    const directory = mkdtempSync(join(tmpdir(), "clanker-fix-migration-"));
    directories.push(directory);
    const dbPath = join(directory, "knowledge.sqlite");
    const backend = new LocalKnowledgeBackend({ dbPath, workspaceId: "local" });
    // Two solutions: one with episode evidence, one legacy.
    backend.db
      .prepare(
        `INSERT INTO solution (id, problem, solution, root_cause, verification, tags, fingerprints,
           scope, repository_id, status, episode_evidence_ids, created_at, updated_at)
         VALUES ('sol-evidence', 'Preview server port collides', 'Bind port 0 after shutdown wait',
           'TIME_WAIT holds the socket', 'verifier passed twice', '["ci","eaddrinuse"]', '["EADDRINUSE"]',
           'repository', 'repo-a', 'verified', '["episode-1"]', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
      )
      .run();
    backend.db
      .prepare(
        `INSERT INTO solution (id, problem, solution, root_cause, verification, tags, fingerprints,
           scope, repository_id, status, episode_evidence_ids, created_at, updated_at)
         VALUES ('sol-legacy', 'Stale metro cache', 'Clear metro cache', 'Native graph kept old modules',
           '', '["expo"]', '[]', 'workspace', '', 'legacy', '[]', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z')`,
      )
      .run();
    backend.close();
    return dbPath;
  }

  test("copies solutions into knowledge as fix entries with aliases", async () => {
    const dbPath = setup();
    expect(pendingSolutionsMigrationCount(dbPath)).toBe(2);

    const result = await migrateSolutionsToKnowledge(dbPath);
    expect(result.migrated).toBe(2);
    expect(result.backupPath).not.toBeNull();
    expect(existsSync(result.backupPath!)).toBe(true);

    const backend = new LocalKnowledgeBackend({ dbPath, workspaceId: "local" });
    try {
      // Both entries are retrievable as fix knowledge.
      await expect(backend.search({ query: "port collides", limit: 5 })).resolves.toHaveLength(1);
      const evidence = await backend.get("sol-evidence");
      expect(evidence.item).toMatchObject({ kind: "fix", status: "provisional" });
      expect(evidence.item.originId).toBe("solution:sol-evidence");
      const legacy = await backend.get("sol-legacy");
      expect(legacy.item).toMatchObject({ kind: "fix", status: "legacy" });

      // The old solution ID resolves through the migration alias.
      await expect(backend.get("sol-evidence")).resolves.toMatchObject({
        item: { originId: "solution:sol-evidence" },
      });
    } finally {
      backend.close();
    }
  });

  test("is repeatable and interruptible: already-migrated solutions are skipped", async () => {
    const dbPath = setup();
    await migrateSolutionsToKnowledge(dbPath);
    expect(pendingSolutionsMigrationCount(dbPath)).toBe(0);

    const second = await migrateSolutionsToKnowledge(dbPath);
    expect(second.migrated).toBe(0);
    expect(second.backupPath).toBeNull();

    const backend = new LocalKnowledgeBackend({ dbPath, workspaceId: "local" });
    try {
      const rows = backend.db
        .prepare("SELECT COUNT(*) AS n FROM knowledge WHERE kind = 'fix'")
        .get() as { n: number };
      expect(rows.n).toBe(2);
    } finally {
      backend.close();
    }
  });
});
