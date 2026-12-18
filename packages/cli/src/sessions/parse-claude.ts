import { redactSecrets } from "@clankeroverflow/memory-core";
import { toolInputText } from "./tool-text";
import type { LineParser, ParsedMessage, ParsedSessionMeta } from "./types";

type Block = { type?: string; text?: string; name?: string; input?: unknown };
type Line = {
  type?: string;
  uuid?: string;
  timestamp?: string;
  sessionId?: string;
  cwd?: string;
  gitBranch?: string;
  customTitle?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  message?: { content?: string | Block[] };
};

function parseLine(line: string): Line | null {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" ? (value as Line) : null;
  } catch {
    return null;
  }
}

function toBlocks(content: string | Block[] | undefined): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
}

function toMessage(
  role: ParsedMessage["role"],
  ts: string | null,
  block: Block,
): Omit<ParsedMessage, "id"> | null {
  if (block.type === "text" && typeof block.text === "string") {
    const text = redactSecrets(block.text).trim();
    return text ? { ts, role, kind: "text", toolName: null, text } : null;
  }
  if (block.type === "tool_use" && block.name) {
    const text = toolInputText(block.input);
    return { ts, role, kind: "tool_call", toolName: block.name, text };
  }
  return null;
}

function updateMeta(meta: ParsedSessionMeta, line: Line) {
  if (line.type === "custom-title" && line.customTitle) meta.title = line.customTitle;
  if (line.isSidechain) return;
  if (line.sessionId) meta.nativeId = line.sessionId;
  if (line.cwd) meta.cwd = line.cwd;
  if (line.gitBranch) meta.branch = line.gitBranch;
  if (line.timestamp && (!meta.startedAt || line.timestamp < meta.startedAt)) {
    meta.startedAt = line.timestamp;
  }
}

/**
 * Claude Code transcript parser. Keeps typed text and tool calls; drops tool
 * results, thinking, sidechains, and harness-injected `isMeta` lines.
 * The post-compaction summary (`isCompactSummary`) is dropped: it restates
 * messages already captured from earlier lines.
 */
export const parseClaude: LineParser = ({ lines }) => {
  const meta: ParsedSessionMeta = {};
  const messages: ParsedMessage[] = [];
  for (const raw of lines) {
    const line = parseLine(raw);
    if (!line) continue;
    updateMeta(meta, line);
    const role = line.type;
    if ((role !== "user" && role !== "assistant") || !line.uuid) continue;
    if (line.isSidechain || line.isMeta || line.isCompactSummary) continue;
    const uuid = line.uuid;
    toBlocks(line.message?.content).forEach((block, index) => {
      const id = `${uuid}#${index}`;
      const message = toMessage(role, line.timestamp ?? null, block);
      if (message) messages.push({ id, ...message });
    });
  }
  return { meta, messages };
};
