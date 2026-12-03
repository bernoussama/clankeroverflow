import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveConfig, type ServerConfig } from "../mcp/config";
import { ingestParsed, openSessionsDb } from "../sessions/store";
import { runDreamCommand } from "./command";
import { memoryIndexPath } from "./paths";

const REPO = "/work/app";
let home: string;
let config: ServerConfig;

function seed(messages: number) {
  const db = openSessionsDb(config.sessionsDbPath);
  ingestParsed(db, {
    path: "/t/a.jsonl",
    inode: 1,
    offset: 0,
    lines: messages,
    harness: "claude",
    repo: REPO,
    result: {
      meta: { nativeId: "a", cwd: REPO, title: "t" },
      messages: Array.from({ length: messages }, (_, i) => ({
        id: `a-${i}`,
        ts: null,
        role: "assistant" as const,
        kind: "text" as const,
        toolName: null,
        text: `message ${i}`,
      })),
    },
  });
  db.close();
}

const answer = JSON.stringify({
  ops: [
    {
      op: "remember",
      id: null,
      kind: "fact",
      title: "Tests run with pnpm",
      content: "Use pnpm test.",
      reason: null,
      evidence: ["m1"],
    },
  ],
  index: ["op0"],
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "clanker-dream-cmd-"));
  config = resolveConfig(
    { HOME: home, XDG_CONFIG_HOME: join(home, "cfg"), XDG_DATA_HOME: join(home, "data") },
    { home },
  );
  config = {
    ...config,
    sessionsDbPath: join(home, "sessions.db"),
    dream: { ...config.dream, enabled: true, minNewMessages: 3 },
  };
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe("dream --if-due wiring", () => {
  const run = (runner: () => Promise<string>, onBattery = false, cfg = config) =>
    runDreamCommand(cfg, { ifDue: true }, { home, runner, onBattery: () => onBattery });

  it("runs the model and writes the personal index when due", async () => {
    seed(3);
    const runner = vi.fn(async () => answer);
    const result = await run(runner);
    expect(result.ran).toBe(true);
    expect(runner).toHaveBeenCalledOnce();
    expect(existsSync(memoryIndexPath(home, REPO, "personal"))).toBe(true);
  });

  it("does nothing when dreaming is disabled", async () => {
    seed(3);
    const runner = vi.fn(async () => answer);
    expect(
      (await run(runner, false, { ...config, dream: { ...config.dream, enabled: false } })).ran,
    ).toBe(false);
    expect(runner).not.toHaveBeenCalled();
  });

  it("waits for enough new messages", async () => {
    seed(2);
    const runner = vi.fn(async () => answer);
    expect((await run(runner)).ran).toBe(false);
    expect(runner).not.toHaveBeenCalled();
  });

  it("skips on battery, and again within the interval after a run", async () => {
    seed(3);
    const runner = vi.fn(async () => answer);
    expect((await run(runner, true)).ran).toBe(false);
    expect((await run(runner, false)).ran).toBe(true);
    seed(0 + 3);
    expect(runner).toHaveBeenCalledOnce();
    const again = await runDreamCommand(
      config,
      { ifDue: true },
      { home, runner, onBattery: () => false },
    );
    expect(again.ran).toBe(false);
    expect(runner).toHaveBeenCalledOnce();
  });
});
