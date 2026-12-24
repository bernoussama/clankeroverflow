import { describe, expect, test } from "vitest";

import { normalizePiEvents, parsePiNdjson } from "./pi-team-proof";
import { piArgs, recordPiEvents } from "./record-pi-team-proof";

const wire = [
  { type: "session", id: "ses_pi", timestamp: "2026-08-12T00:00:00.000Z" },
  { type: "agent_start" },
  {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Searching first." }],
      usage: {
        input: 6,
        output: 2,
        cacheRead: 1,
        cacheWrite: 2,
        totalTokens: 10,
        cost: { total: 0.1 },
      },
    },
  },
  {
    type: "tool_execution_start",
    toolCallId: "call_search",
    toolName: "clankeroverflow_search_solutions",
    args: { query: "EADDRINUSE" },
    timestamp: 110,
  },
  {
    type: "tool_execution_end",
    toolCallId: "call_search",
    toolName: "clankeroverflow_search_solutions",
    result: { content: [{ type: "text", text: "ID: fix-eaddr" }] },
    isError: false,
    timestamp: 119,
  },
  {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Fixed and verified." }],
      usage: {
        input: 10,
        output: 3,
        cacheRead: 2,
        cacheWrite: 2,
        totalTokens: 20,
        cost: { total: 0.2 },
      },
    },
  },
  { type: "agent_end" },
];

describe("Pi team-proof recorder adapter", () => {
  test("uses JSON mode with max thinking and no session", () => {
    expect(piArgs("Fix the fixture")).toEqual([
      "--mode",
      "json",
      "--no-session",
      "--exclude-tools",
      "ask_question",
      "--thinking",
      "max",
      "--provider",
      "openrouter",
      "--model",
      "deepseek/deepseek-v4-flash-0731",
      "Fix the fixture",
    ]);
  });

  test("uses xhigh thinking for GPT-5.6 Luna", () => {
    expect(piArgs("Fix the fixture", "openrouter/openai/gpt-5.6-luna")).toContain("xhigh");
  });

  test("parses session, tool execution, usage, and completion", () => {
    const source = [...wire, "not-json"]
      .map((event) => (typeof event === "string" ? event : JSON.stringify(event)))
      .join("\n");
    const events = parsePiNdjson(source);
    expect(events).toHaveLength(7);
    const trace = normalizePiEvents(events);
    expect(trace.sessionId).toBe("ses_pi");
    expect(trace.completed).toBe(true);
    expect(trace.toolCalls[0]).toMatchObject({
      name: "clankeroverflow_search_solutions",
      status: "completed",
      input: { query: "EADDRINUSE" },
      output: "ID: fix-eaddr",
    });
    expect(trace.usage).toMatchObject({
      inputTokens: 16,
      cachedInputTokens: 3,
      outputTokens: 5,
      cacheWriteTokens: 4,
      totalTokens: 30,
      reportedCost: 0.3,
      stepCount: 2,
    });
  });

  test("normalizes a completed Pi stream into a team run", () => {
    const run = recordPiEvents(wire, {
      scenarioId: "eaddrinuse-ci-seed",
      familyId: "eaddrinuse-ci",
      episode: "seed",
      condition: "isolated_memory",
      verifier: { passed: true, evidence: "external verifier passed" },
    });
    expect(run.status).toBe("completed");
    expect(run.sessionId).toBe("ses_pi");
    expect(run.toolCalls).toHaveLength(1);
    expect(run.finalAnswer).toBe("Fixed and verified.");
  });
});
