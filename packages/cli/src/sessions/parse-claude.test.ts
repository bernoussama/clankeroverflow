import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { parseClaude } from "./parse-claude";

const lines = readFileSync(new URL("./__fixtures__/claude.jsonl", import.meta.url), "utf8")
  .split("\n")
  .filter(Boolean);
const run = (input = lines) => parseClaude({ fileId: "f", firstLineNumber: 1, lines: input });

describe("parseClaude", () => {
  const { meta, messages } = run();

  test("keeps text and tool calls with uniform ids, in order", () => {
    expect(messages.map((m) => [m.id, m.role, m.kind, m.toolName])).toEqual([
      ["u1#0", "user", "text", null],
      ["a1#1", "assistant", "text", null],
      ["a1#2", "assistant", "tool_call", "Bash"],
      ["a2#0", "assistant", "text", null],
      ["a2#1", "assistant", "tool_call", "Write"],
      ["u5#0", "user", "text", null],
    ]);
    expect(messages.find((m) => m.id === "a1#2")?.text).toBe(
      '{"command":"pnpm build","description":"build"}',
    );
    expect(messages[0]?.ts).toBe("2026-01-02T10:00:00.000Z");
  });

  test("drops tool results, thinking, sidechains, meta, compact summaries, bad lines", () => {
    const all = JSON.stringify(messages);
    for (const dropped of ["TOOL OUTPUT", "SIDECHAIN", "hmm", "skill", "COMPACT SUMMARY"]) {
      expect(all).not.toContain(dropped);
    }
  });

  test("redacts seeded secrets, including JSON-style keys inside tool input", () => {
    const all = JSON.stringify(messages);
    for (const secret of ["hunter2hunter2", "abc123secret", "sk_live_abcdefgh12345", "zzz999zzz"]) {
      expect(all).not.toContain(secret);
    }
  });

  test("collects meta: earliest timestamp, latest title and branch", () => {
    expect(meta).toEqual({
      nativeId: "sess-1",
      cwd: "/work/demo",
      branch: "fix/build",
      title: "Final title",
      startedAt: "2026-01-02T09:59:00.000Z",
    });
  });

  test("ids are stable when the same lines are re-read from a later offset", () => {
    const again = parseClaude({ fileId: "f", firstLineNumber: 50, lines });
    expect(again.messages.map((m) => m.id)).toEqual(messages.map((m) => m.id));
  });
});
