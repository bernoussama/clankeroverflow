import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, test } from "vitest";

describe("team-proof search timing adapter", () => {
  test("unlocks debugging only after search completion", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "team-proof-adapter-"));
    const previous = {
      condition: process.env.TEAM_PROOF_CONDITION,
      episodeId: process.env.TEAM_PROOF_EPISODE_ID,
      stateRoot: process.env.TEAM_PROOF_WORKER_STATE,
    };
    process.env.TEAM_PROOF_CONDITION = "isolated_memory";
    process.env.TEAM_PROOF_EPISODE_ID = "adapter-test";
    process.env.TEAM_PROOF_WORKER_STATE = stateRoot;
    try {
      const moduleUrl = pathToFileURL(
        join(
          process.cwd(),
          "clankeroverflow-mcp-workspace/team-proof/opencode/team-proof-adapter.mjs",
        ),
      );
      moduleUrl.searchParams.set("test", `${Date.now()}-${Math.random()}`);
      const module = (await import(moduleUrl.href)) as {
        TeamProofMemoryAdapter: () => Promise<Record<string, (...args: any[]) => Promise<void>>>;
      };
      const hooks = await module.TeamProofMemoryAdapter();
      const before = hooks["tool.execute.before"]!;
      const after = hooks["tool.execute.after"]!;

      await expect(before({ tool: "bash" }, { args: { command: "ls" } })).rejects.toThrow(
        "requires clankeroverflow_search_solutions",
      );
      await before({ tool: "clankeroverflow_search_solutions" }, { args: { query: "TS2307" } });
      await expect(before({ tool: "bash" }, { args: { command: "ls" } })).rejects.toThrow(
        "requires clankeroverflow_search_solutions",
      );

      await after({ tool: "clankeroverflow_search_solutions" });
      await expect(before({ tool: "bash" }, { args: { command: "ls" } })).resolves.toBeUndefined();
      expect(existsSync(join(stateRoot, "searches", "adapter-test.json"))).toBe(true);
    } finally {
      for (const [key, value] of Object.entries({
        TEAM_PROOF_CONDITION: previous.condition,
        TEAM_PROOF_EPISODE_ID: previous.episodeId,
        TEAM_PROOF_WORKER_STATE: previous.stateRoot,
      })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});
