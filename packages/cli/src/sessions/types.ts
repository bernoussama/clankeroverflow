/**
 * Shared contract between transcript parsers and the session store.
 * See docs/plans/2026-12-02-session-capture-spike.md.
 */

export type Harness = "claude" | "codex";

/** One retained message. `text` is already redacted by the parser. */
export type ParsedMessage = {
  /** Stable across re-reads: Claude line uuid, or `${fileId}:${lineNumber}` for Codex. */
  id: string;
  ts: string | null;
  role: "user" | "assistant";
  kind: "text" | "tool_call";
  toolName: string | null;
  text: string;
};

/** Session fields a parser may learn from any line; later values win. */
export type ParsedSessionMeta = {
  nativeId?: string;
  cwd?: string;
  branch?: string;
  title?: string;
  startedAt?: string;
};

export type ParseResult = {
  meta: ParsedSessionMeta;
  messages: ParsedMessage[];
};

/**
 * Parse complete JSONL lines from one transcript file.
 * `firstLineNumber` is the 1-based number of `lines[0]` within the file.
 * Malformed lines are skipped, never thrown.
 */
export type LineParser = (input: {
  fileId: string;
  firstLineNumber: number;
  lines: string[];
}) => ParseResult;
