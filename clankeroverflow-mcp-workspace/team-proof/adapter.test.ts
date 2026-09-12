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

  test("Pi gate unlocks debugging only after search execution ends", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "team-proof-pi-gate-"));
    const previous = {
      condition: process.env.TEAM_PROOF_CONDITION,
      episodeId: process.env.TEAM_PROOF_EPISODE_ID,
      stateRoot: process.env.TEAM_PROOF_WORKER_STATE,
    };
    process.env.TEAM_PROOF_CONDITION = "isolated_memory";
    process.env.TEAM_PROOF_EPISODE_ID = "pi-adapter-test";
    process.env.TEAM_PROOF_WORKER_STATE = stateRoot;
    try {
      const moduleUrl = pathToFileURL(
        join(process.cwd(), "clankeroverflow-mcp-workspace/team-proof/pi/team-proof-gate.mjs"),
      );
      moduleUrl.searchParams.set("test", `${Date.now()}-${Math.random()}`);
      const module = (await import(moduleUrl.href)) as {
        createTeamProofGate: () => {
          beforeToolCall: (
            toolName: string,
            input: unknown,
          ) => { block: true; reason: string } | undefined;
          afterToolEnd: (toolName: string, status?: unknown) => Promise<void>;
        };
      };
      const gate = module.createTeamProofGate();
      expect(gate.beforeToolCall("read", { path: "server.mjs" })?.block).toBe(true);
      expect(gate.beforeToolCall("bash", { command: "clanker search EADDRINUSE" })?.block).toBe(
        true,
      );
      expect(gate.beforeToolCall("bash", { command: "ls" })?.block).toBe(true);
      expect(
        gate.beforeToolCall("clankeroverflow_search_solutions", { query: "EADDRINUSE" }),
      ).toBeUndefined();
      await gate.afterToolEnd("clankeroverflow_search_solutions");
      expect(gate.beforeToolCall("read", { path: "server.mjs" })).toBeUndefined();
      expect(gate.beforeToolCall("bash", { command: "clanker learn --problem x" })?.block).toBe(
        true,
      );
      expect(existsSync(join(stateRoot, "searches", "pi-adapter-test.json"))).toBe(true);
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

  test("Pi gate keeps debugging locked after a failed search", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "team-proof-pi-failed-search-"));
    const previous = {
      condition: process.env.TEAM_PROOF_CONDITION,
      episodeId: process.env.TEAM_PROOF_EPISODE_ID,
      stateRoot: process.env.TEAM_PROOF_WORKER_STATE,
    };
    process.env.TEAM_PROOF_CONDITION = "isolated_memory";
    process.env.TEAM_PROOF_EPISODE_ID = "pi-failed-search";
    process.env.TEAM_PROOF_WORKER_STATE = stateRoot;
    try {
      const moduleUrl = pathToFileURL(
        join(process.cwd(), "clankeroverflow-mcp-workspace/team-proof/pi/team-proof-gate.mjs"),
      );
      moduleUrl.searchParams.set("test", `${Date.now()}-${Math.random()}`);
      const module = (await import(moduleUrl.href)) as {
        createTeamProofGate: () => {
          searched: boolean;
          beforeToolCall: (toolName: string, input: unknown) => unknown;
          afterToolEnd: (toolName: string, status?: unknown) => Promise<void>;
        };
      };
      const gate = module.createTeamProofGate();

      await gate.afterToolEnd("clankeroverflow_search_solutions", { isError: true });

      expect(gate.searched).toBe(false);
      expect(gate.beforeToolCall("read", { path: "server.mjs" })).toMatchObject({ block: true });
      expect(existsSync(join(stateRoot, "searches", "pi-failed-search.json"))).toBe(false);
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

  test("Pi gate keeps debugging locked after a timed-out search", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "team-proof-pi-timeout-search-"));
    const previous = {
      condition: process.env.TEAM_PROOF_CONDITION,
      episodeId: process.env.TEAM_PROOF_EPISODE_ID,
      stateRoot: process.env.TEAM_PROOF_WORKER_STATE,
    };
    process.env.TEAM_PROOF_CONDITION = "isolated_memory";
    process.env.TEAM_PROOF_EPISODE_ID = "pi-timeout-search";
    process.env.TEAM_PROOF_WORKER_STATE = stateRoot;
    try {
      const moduleUrl = pathToFileURL(
        join(process.cwd(), "clankeroverflow-mcp-workspace/team-proof/pi/team-proof-gate.mjs"),
      );
      moduleUrl.searchParams.set("test", `${Date.now()}-${Math.random()}`);
      const module = (await import(moduleUrl.href)) as {
        createTeamProofGate: () => {
          searched: boolean;
          beforeToolCall: (toolName: string, input: unknown) => unknown;
          afterToolEnd: (toolName: string, status?: unknown) => Promise<void>;
        };
      };
      const gate = module.createTeamProofGate();

      await gate.afterToolEnd("clankeroverflow_search_solutions", { status: "timeout" });

      expect(gate.searched).toBe(false);
      expect(gate.beforeToolCall("bash", { command: "ls" })).toMatchObject({ block: true });
      expect(existsSync(join(stateRoot, "searches", "pi-timeout-search.json"))).toBe(false);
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

  test("Pi search tool maps MCP args onto clanker search argv", async () => {
    const moduleUrl = pathToFileURL(
      join(process.cwd(), "clankeroverflow-mcp-workspace/team-proof/pi/team_proof_search.mjs"),
    );
    moduleUrl.searchParams.set("test", `${Date.now()}-${Math.random()}`);
    const module = (await import(moduleUrl.href)) as {
      SEARCH_TOOL_NAME: string;
      buildClankerSearchArgs: (params: Record<string, unknown>) => string[];
    };
    expect(module.SEARCH_TOOL_NAME).toBe("clankeroverflow_search_solutions");
    expect(module.buildClankerSearchArgs({ query: "EADDRINUSE" })).toEqual([
      "search",
      "EADDRINUSE",
      "-l",
      "1",
      "-m",
      "auto",
      "--source",
      "configured",
    ]);
    expect(
      module.buildClankerSearchArgs({
        query: "TS2307 pnpm",
        limit: 3,
        mode: "keyword",
        source: "local",
      }),
    ).toEqual(["search", "TS2307 pnpm", "-l", "3", "-m", "keyword", "--source", "local"]);
  });
});
