/**
 * Wire adapter for `pi --mode json`. Grade only the resulting TeamRunRecord.
 */
import type { OpenCodeTrace, TeamUsage } from "./opencode-team-proof";

export type PiJsonEvent = {
  type?: string;
  id?: string;
  timestamp?: number | string;
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  input?: unknown;
  isError?: boolean;
  result?: unknown;
  message?: {
    role?: string;
    content?: unknown;
    usage?: unknown;
    timestamp?: number | string;
    error?: unknown;
  };
  error?: unknown;
  [key: string]: unknown;
};

function textValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textValue).filter(Boolean).join("\n");
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  if (typeof record.text === "string") return record.text;
  if (Array.isArray(record.content)) return textValue(record.content);
  return Object.values(record).map(textValue).filter(Boolean).join("\n");
}

function finiteNumber(...values: unknown[]) {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function timestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function usageFrom(value: unknown): TeamUsage {
  const empty: TeamUsage = {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    cacheWriteTokens: 0,
    reportedCost: 0,
    elapsedMs: 0,
    stepCount: 0,
  };
  if (!value || typeof value !== "object") return empty;
  const record = value as Record<string, unknown>;
  const cost =
    record.cost && typeof record.cost === "object"
      ? (record.cost as Record<string, unknown>)
      : undefined;
  const input = finiteNumber(record.input, record.inputTokens) ?? 0;
  const output = finiteNumber(record.output, record.outputTokens) ?? 0;
  const cacheRead = finiteNumber(record.cacheRead, record.cachedInputTokens) ?? 0;
  const cacheWrite = finiteNumber(record.cacheWrite, record.cacheWriteTokens) ?? 0;
  const reasoning = finiteNumber(record.reasoning, record.reasoningTokens) ?? 0;
  const total =
    finiteNumber(record.totalTokens, record.total) ?? input + output + cacheRead + reasoning;
  return {
    inputTokens: input,
    cachedInputTokens: cacheRead,
    outputTokens: output,
    reasoningTokens: reasoning,
    totalTokens: total,
    cacheWriteTokens: cacheWrite,
    reportedCost: finiteNumber(cost?.total, record.cost) ?? 0,
    elapsedMs: 0,
    stepCount: 1,
  };
}

function addUsage(left: TeamUsage, right: TeamUsage): TeamUsage {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    reasoningTokens: left.reasoningTokens + right.reasoningTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
    reportedCost: Number((left.reportedCost + right.reportedCost).toFixed(12)),
    elapsedMs: left.elapsedMs,
    stepCount: left.stepCount + right.stepCount,
  };
}

export function parsePiNdjson(source: string): PiJsonEvent[] {
  return source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const parsed = JSON.parse(line) as unknown;
        return parsed && typeof parsed === "object" ? [parsed as PiJsonEvent] : [];
      } catch {
        return [];
      }
    });
}

export function normalizePiEvents(events: PiJsonEvent[]): OpenCodeTrace {
  const toolCalls: OpenCodeTrace["toolCalls"] = [];
  const started = new Map<string, { startedAt: number; args?: unknown }>();
  const text: string[] = [];
  const errors: string[] = [];
  let usage: TeamUsage = {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    cacheWriteTokens: 0,
    reportedCost: 0,
    elapsedMs: 0,
    stepCount: 0,
  };
  let sessionId: string | null = null;
  let completed = false;
  let lastTimestamp = 0;
  let firstTimestamp: number | null = null;

  const noteTime = (value: unknown) => {
    const time = timestampMs(value);
    if (time === null) return null;
    if (firstTimestamp === null) firstTimestamp = time;
    lastTimestamp = Math.max(lastTimestamp, time);
    return time;
  };

  for (const [index, event] of events.entries()) {
    const type = String(event.type ?? "");
    noteTime(event.timestamp);
    if (type === "session" && typeof event.id === "string") sessionId = event.id;
    if (type === "message_end") {
      const messageText = textValue(event.message?.content).trim();
      if (messageText && event.message?.role === "assistant") text.push(messageText);
      if (event.message?.usage) usage = addUsage(usage, usageFrom(event.message.usage));
      noteTime(event.message?.timestamp);
      if (event.message?.error) {
        const message = textValue(event.message.error).trim() || "Pi error";
        errors.push(message);
      }
    }
    if (type === "tool_execution_start") {
      const id = String(event.toolCallId ?? `tool-${index}`);
      started.set(id, {
        startedAt: noteTime(event.timestamp) ?? 0,
        args: event.args ?? event.input,
      });
    }
    if (type === "tool_execution_end") {
      const id = String(event.toolCallId ?? `tool-${index}`);
      const prior = started.get(id);
      const endedAt = noteTime(event.timestamp) ?? undefined;
      const output = textValue(event.result);
      const isError = event.isError === true;
      if (isError) errors.push(output.trim() || "Pi tool error");
      toolCalls.push({
        id,
        name: String(event.toolName ?? "unknown"),
        status: isError ? "error" : "completed",
        input: event.args ?? event.input ?? prior?.args,
        output,
        error: isError ? output.trim() || "Pi tool error" : undefined,
        startedAt: prior?.startedAt,
        endedAt,
        eventIndex: index,
      });
    }
    if (type === "error" || event.error !== undefined) {
      const message = textValue(event.error).trim() || "Pi error";
      errors.push(message);
    }
    if (type === "agent_end") completed = errors.length === 0;
  }

  usage.elapsedMs =
    firstTimestamp !== null && lastTimestamp > 0 ? Math.max(0, lastTimestamp - firstTimestamp) : 0;

  return {
    events: events.map((event, index) => ({
      index,
      type: String(event.type ?? "unknown"),
      timestamp: timestampMs(event.timestamp),
      sessionId,
    })),
    toolCalls,
    text,
    errors: [...new Set(errors)],
    usage,
    completed,
    finalAnswer: text.at(-1)?.trim() ?? "",
    sessionId,
  };
}
