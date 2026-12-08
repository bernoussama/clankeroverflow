import { describe, expect, test } from "vitest";
import { parseClaude } from "./parse-claude";
import { parseCodex } from "./parse-codex";
import { capToolText } from "./tool-text";

const claudeTool = (input: unknown) =>
  parseClaude({
    fileId: "f",
    firstLineNumber: 1,
    lines: [
      JSON.stringify({
        type: "assistant",
        uuid: "a",
        message: { content: [{ type: "tool_use", name: "T", input }] },
      }),
    ],
  }).messages[0]?.text ?? "";

const codexCall = (payload: object) =>
  parseCodex({
    fileId: "r",
    firstLineNumber: 1,
    lines: [JSON.stringify({ type: "response_item", payload })],
  }).messages[0]?.text ?? "";

describe("tool call text", () => {
  test("redacts values with escaped quotes before serializing", () => {
    const text = claudeTool({ command: 'API_KEY="abc def" run' });
    expect(text).not.toContain("abc");
    expect(text).not.toContain("def");
  });

  test("codex function_call arguments: parsed and redacted, raw fallback redacted", () => {
    const parsed = codexCall({
      type: "function_call",
      name: "shell",
      arguments: JSON.stringify({ cmd: 'API_KEY="abc def" run' }),
    });
    expect(parsed).not.toMatch(/abc|def/);
    const raw = codexCall({
      type: "function_call",
      name: "shell",
      arguments: "TOKEN=zzz999 {oops",
    });
    expect(raw).not.toContain("zzz999");
  });

  test("drops bulk bodies, keeps paths", () => {
    const text = claudeTool({
      file_path: "/a/b.ts",
      content: "WHOLE FILE",
      edits: [{ old_string: "OLD", new_string: "NEW" }],
      new_source: "CELL",
    });
    expect(text).toBe('{"file_path":"/a/b.ts","edits":[{}]}');
  });

  test("caps text at 2 KB with an ellipsis, never splitting a surrogate pair", () => {
    const text = claudeTool({ command: "x".repeat(5000) });
    expect(text.length).toBe(2049);
    expect(text.endsWith("…")).toBe(true);
    const emoji = capToolText("a".repeat(2047) + "😀😀");
    expect(emoji).toBe("a".repeat(2047) + "…");
    expect(capToolText("short")).toBe("short");
  });

  test("codex non-patch custom tools keep redacted, capped input", () => {
    const text = codexCall({
      type: "custom_tool_call",
      name: "exec",
      input: "run TOKEN=abc12345 " + "x".repeat(5000),
    });
    expect(text).not.toContain("abc12345");
    expect(text.startsWith("run TOKEN=<redacted>")).toBe(true);
    expect(text.length).toBe(2049);
  });

  test("codex apply_patch keeps only file headers", () => {
    const input = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@",
      "-old secret body",
      "+new body",
      "*** Add File: src/b.ts",
      "+content",
      "*** End Patch",
    ].join("\n");
    expect(codexCall({ type: "custom_tool_call", name: "apply_patch", input })).toBe(
      "*** Update File: src/a.ts\n*** Add File: src/b.ts",
    );
  });
});
