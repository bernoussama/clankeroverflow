import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { parseCodex } from "./parse-codex";

const lines = readFileSync(new URL("./__fixtures__/codex.jsonl", import.meta.url), "utf8")
  .split("\n")
  .filter(Boolean);

describe("parseCodex", () => {
  const { meta, messages } = parseCodex({ fileId: "rollout-1", firstLineNumber: 1, lines });

  test("keeps messages and tool calls with file:line ids, per-block suffix", () => {
    expect(messages.map((m) => [m.id, m.role, m.kind, m.toolName])).toEqual([
      ["rollout-1:4#0", "user", "text", null],
      ["rollout-1:7#0", "assistant", "text", null],
      ["rollout-1:7#1", "assistant", "text", null],
      ["rollout-1:8#0", "assistant", "tool_call", "shell"],
      ["rollout-1:10#0", "assistant", "tool_call", "exec"],
      ["rollout-1:12#0", "assistant", "text", null],
      ["rollout-1:16#0", "user", "text", null],
    ]);
    expect(messages[4]?.text).toBe('const r = await tools.exec_command({cmd: "ls"});');
  });

  test("drops developer, injected context, reasoning, outputs, events, compaction, bad lines", () => {
    const all = JSON.stringify(messages);
    for (const dropped of [
      "DEVELOPER",
      "INJECTED",
      "environment_context",
      "EVENT",
      "OUTPUT MUST DROP",
      "COMPACTION",
      "REPLAY",
    ]) {
      expect(all).not.toContain(dropped);
    }
  });

  test("redacts seeded secrets, including JSON-style keys", () => {
    const all = JSON.stringify(messages);
    for (const secret of ["swordfish99", "abcd1234efgh", "sk_live_abcdefgh12345"]) {
      expect(all).not.toContain(secret);
    }
  });

  test("meta comes from session_meta; resumed meta keeps the original start", () => {
    expect(meta).toEqual({
      nativeId: "codex-sess-1",
      cwd: "/work/demo",
      branch: "main",
      startedAt: "2026-01-02T10:00:00.000Z",
    });
  });

  test("uses firstLineNumber for ids", () => {
    const tail = parseCodex({ fileId: "r", firstLineNumber: 100, lines: lines.slice(2, 4) });
    expect(tail.messages[0]?.id).toBe("r:101#0");
  });
});
