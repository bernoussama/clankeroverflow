import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, it, expect } from "vitest";
import {
  generateCodexHooks,
  generateCursorHooks,
  generateClaudeHooks,
  installHooks,
  markOwn,
  removeOwn,
  mergeCursorHooks,
} from "./install.js";

const opts = {
  postToolUseScript: "/x/post-tool-use.mjs",
  sessionStartScript: "/x/session-start.mjs",
};

describe("markOwn / removeOwn", () => {
  it("generates the documented nested Codex command-handler shape", () => {
    const codex = generateCodexHooks(opts);
    const postToolUse = (codex.hooks as Record<string, any[]>).PostToolUse;

    expect(postToolUse[0].hooks[0]).toMatchObject({
      type: "command",
      command: "clanker hook-event --adapter codex --event PostToolUse",
      timeout: 5,
    });
  });

  it("installs Codex hooks in hooks.json without changing config.toml", async () => {
    const home = mkdtempSync(join(tmpdir(), "clanker-codex-hooks-"));
    const codexDir = join(home, ".codex");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(join(codexDir, "config.toml"), 'model = "gpt-test"\n', "utf8");
    writeFileSync(
      join(codexDir, "hooks.json"),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "echo user-hook" }] }],
        },
      }),
      "utf8",
    );

    try {
      await expect(installHooks("codex", { ...opts, home })).resolves.toMatchObject([
        { harness: "codex", status: "configured" },
      ]);
      const installed = JSON.parse(readFileSync(join(codexDir, "hooks.json"), "utf8"));
      expect(installed.hooks.Stop).toHaveLength(2);
      expect(installed.hooks.Stop[0].hooks[0].command).toBe("echo user-hook");
      expect(installed.hooks.Stop[1].hooks[0].command).toContain("--adapter codex --event Stop");
      expect(readFileSync(join(codexDir, "config.toml"), "utf8")).toBe('model = "gpt-test"\n');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("marks Cursor hook entries even though they have no `type` field", () => {
    // Cursor entries are { command, matcher } — no `type`. Regression guard:
    // previously markOwn required `type` and skipped these, so re-installs
    // produced duplicates.
    const cursor = generateCursorHooks(opts);
    const marked = markOwn(cursor);

    const postToolUse = (marked.hooks as Record<string, any[]>).postToolUse;
    expect(postToolUse).toHaveLength(1);
    expect(postToolUse[0]).toHaveProperty("_clankeroverflow", true);
    expect(postToolUse[0]).toHaveProperty("command");
    expect(postToolUse[0]).not.toHaveProperty("type");
  });

  it("marks Claude/ZCode hook entries (which carry `type: command`)", () => {
    const claude = generateClaudeHooks(opts);
    const marked = markOwn(claude);

    const postToolUse = (marked.hooks as Record<string, any[]>).PostToolUse;
    const inner = postToolUse[0].hooks[0];
    expect(inner).toHaveProperty("_clankeroverflow", true);
    expect(inner).toHaveProperty("type", "command");

    const stop = (marked.hooks as Record<string, any[]>).Stop;
    expect(stop[0].hooks[0]).toHaveProperty("_clankeroverflow", true);
  });

  it("removeOwn strips our entries but preserves user entries", () => {
    const own = markOwn(generateCursorHooks(opts));
    // A foreign hook the user added themselves.
    const userEntry = { command: "echo hello", matcher: "Bash" };

    const withUser = {
      version: 1,
      hooks: {
        postToolUse: [...(own.hooks as Record<string, any[]>).postToolUse, userEntry],
      },
    };

    const cleaned = removeOwn(withUser);
    const remaining = (cleaned.hooks as Record<string, any[]>).postToolUse;
    expect(remaining).toEqual([userEntry]);
  });

  it("re-merging own hooks into an already-marked config does not duplicate (Cursor)", () => {
    // Mirror the real installHooks flow: own = markOwn(generate(...)), then
    // merge into the (marked) on-disk config and write back. Markers persist
    // on disk, so a second install reads them and removeOwn prunes our entries
    // before re-appending — no duplicates.
    const own = markOwn(generateCursorHooks(opts));

    // First install into an empty config.
    const first = mergeCursorHooks({}, own);
    // Second install on top of the first (which carries our markers).
    const second = mergeCursorHooks(first, own);

    const hooks = second.hooks as Record<string, any[]>;
    expect(hooks.postToolUse).toHaveLength(1);
    expect(hooks.beforeSubmitPrompt).toHaveLength(1);
  });
});
