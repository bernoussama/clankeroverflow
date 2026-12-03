import { redactSecrets } from "@clankeroverflow/memory-core";
import { capToolText, patchHeaderText, rawArgumentsText } from "./tool-text";
import type { LineParser, ParsedMessage, ParsedSessionMeta } from "./types";

type Block = { type?: string; text?: string };
type Payload = {
  type?: string;
  role?: string;
  content?: Block[];
  name?: string;
  arguments?: string;
  input?: string;
  id?: string;
  cwd?: string;
  timestamp?: string;
  git?: { branch?: string } | null;
};
type Line = { type?: string; timestamp?: string; payload?: Payload };

// Context Codex injects as user turns; real prompts never start with these.
const INJECTED_PREFIXES = [
  "# AGENTS.md instructions",
  "<environment_context>",
  "<user_instructions>",
  "<skill>",
  "<turn_aborted>",
  "<subagent_notification>",
];

function parseLine(line: string): Line | null {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" ? (value as Line) : null;
  } catch {
    return null;
  }
}

function isInjected(text: string) {
  const head = text.trimStart();
  return INJECTED_PREFIXES.some((prefix) => head.startsWith(prefix));
}

function messageBlocks(payload: Payload, id: string, ts: string | null): ParsedMessage[] {
  const role = payload.role;
  if (role !== "user" && role !== "assistant") return [];
  const out: ParsedMessage[] = [];
  (payload.content ?? []).forEach((block, index) => {
    if (typeof block.text !== "string" || isInjected(block.text)) return;
    const text = redactSecrets(block.text).trim();
    if (!text) return;
    out.push({ id: `${id}#${index}`, ts, role, kind: "text", toolName: null, text });
  });
  return out;
}

function toolCall(payload: Payload, id: string, ts: string | null): ParsedMessage[] {
  const custom = payload.type === "custom_tool_call";
  const raw = custom ? payload.input : payload.arguments;
  if (!payload.name || typeof raw !== "string") return [];
  // apply_patch bodies are file contents: keep headers only. Other custom tools are code/commands: keep input.
  const text = !custom
    ? rawArgumentsText(raw)
    : payload.name === "apply_patch"
      ? patchHeaderText(raw)
      : capToolText(redactSecrets(raw));
  return [
    { id: `${id}#0`, ts, role: "assistant", kind: "tool_call", toolName: payload.name, text },
  ];
}

function updateMeta(meta: ParsedSessionMeta, payload: Payload) {
  if (payload.id) meta.nativeId = payload.id;
  if (payload.cwd) meta.cwd = payload.cwd;
  if (payload.git?.branch) meta.branch = payload.git.branch;
  if (payload.timestamp) meta.startedAt = payload.timestamp;
}

/**
 * Codex rollout parser. Keeps user/assistant messages and tool calls; drops
 * developer/system messages, injected context, reasoning, outputs, and events.
 */
export const parseCodex: LineParser = ({ fileId, firstLineNumber, lines }) => {
  const meta: ParsedSessionMeta = {};
  const messages: ParsedMessage[] = [];
  lines.forEach((raw, offset) => {
    const line = parseLine(raw);
    const payload = line?.payload;
    if (!line || !payload) return;
    if (line.type === "session_meta") return updateMeta(meta, payload);
    if (line.type !== "response_item") return;
    const id = `${fileId}:${firstLineNumber + offset}`;
    const ts = line.timestamp ?? null;
    if (payload.type === "message") messages.push(...messageBlocks(payload, id, ts));
    else if (payload.type === "function_call" || payload.type === "custom_tool_call") {
      messages.push(...toolCall(payload, id, ts));
    }
  });
  return { meta, messages };
};
