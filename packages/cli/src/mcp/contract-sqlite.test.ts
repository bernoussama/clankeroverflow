import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { runKnowledgeBackendContract } from "@clankeroverflow/memory-core";

import { LocalKnowledgeBackend } from "./knowledge";

describe("knowledge backend contract (SQLite)", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });

  test("LocalKnowledgeBackend satisfies the shared knowledge contract", async () => {
    const directory = mkdtempSync(join(tmpdir(), "clanker-contract-sqlite-"));
    directories.push(directory);
    const backend = new LocalKnowledgeBackend({
      dbPath: join(directory, "knowledge.sqlite"),
      workspaceId: "team-a",
    });

    try {
      await runKnowledgeBackendContract({
        remember: async (input) => {
          const result = await backend.remember(input);
          return { id: result.id, revision: result.revision };
        },
        revise: async (input) => {
          const { reviseId, ...rest } = input;
          const result = await backend.revise({ ...rest, id: reviseId });
          return { id: result.id, revision: result.revision };
        },
        retract: async (id) => {
          await backend.retract(id);
        },
        remove: async (id) => {
          await backend.delete(id);
        },
        search: async (query, options) => {
          const results = await backend.search({ query, limit: 10, ...options });
          return results.map((row) => ({ id: row.id }));
        },
        getStatus: async (id) => {
          try {
            const detail = await backend.get(id);
            return detail.item.status;
          } catch {
            return null;
          }
        },
        getRecommendation: async (id) => {
          try {
            const detail = await backend.get(id);
            return detail.item.reuseRecommendation;
          } catch {
            return null;
          }
        },
      });
      expect(true).toBe(true);
    } finally {
      backend.close();
    }
  });
});
