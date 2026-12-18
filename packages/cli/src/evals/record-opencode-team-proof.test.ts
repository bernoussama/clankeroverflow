import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "vitest";

import {
  gradeTeamRun,
  normalizeOpenCodeEvents,
  parseOpenCodeNdjson,
  type OpenCodeEvent,
} from "./opencode-team-proof";
import {
  opencodeArgs,
  opencodeCommand,
  parseOpenCodeEvents,
  parseOpenCodeTrace,
  parseOpenCodeUsage,
  recordOpenCodeEvents,
  writeTeamProofReport,
} from "./record-opencode-team-proof";

const wire = [
  {
    type: "text",
    timestamp: 100,
    sessionID: "ses_test",
    part: { type: "text", text: "Inspecting the failure." },
  },
  {
    type: "tool_use",
    timestamp: 110,
    sessionID: "ses_test",
    part: {
      id: "prt_tool",
      type: "tool",
      tool: "mcp__clankeroverflow__search_solutions",
      state: {
        status: "completed",
        input: { query: "EADDRINUSE" },
        output: "ID: fix-eaddr",
        metadata: { resultIds: ["fix-eaddr"] },
        time: { start: 111, end: 119 },
      },
    },
  },
  {
    type: "step_finish",
    timestamp: 120,
    sessionID: "ses_test",
    part: {
      type: "step-finish",
      reason: "tool-calls",
      tokens: { total: 10, input: 6, output: 2, reasoning: 1, cache: { read: 1, write: 2 } },
      cost: 0.1,
    },
  },
  {
    type: "error",
    timestamp: 130,
    sessionID: "ses_test",
    error: { name: "ProviderError", data: { message: "temporary failure" } },
  },
  {
    type: "step_finish",
    timestamp: 140,
    sessionID: "ses_test",
    part: {
      type: "step-finish",
      reason: "stop",
      tokens: { total: 20, input: 10, output: 3, reasoning: 0, cache: { read: 2, write: 2 } },
      cost: 0.2,
    },
  },
];

describe("OpenCode 1.18.16 recorder adapter", () => {
  test("uses JSON NDJSON mode and preserves the real run shape", () => {
    const args = opencodeArgs(
      { workspaceDir: "/tmp/worker", model: "opencode/deepseek-v4-flash-free", agent: "default" },
      "Fix the fixture",
    );

    expect(opencodeCommand()).toBe(process.env.OPENCODE_BIN || "opencode");
    expect(args).toEqual([
      "run",
      "--format",
      "json",
      "--model",
      "opencode/deepseek-v4-flash-free",
      "--dir",
      "/tmp/worker",
      "--agent",
      "default",
      "Fix the fixture",
    ]);
  });

  test("parses text, tool state, errors, and every step_finish usage record", () => {
    const source = [...wire, "not-json"]
      .map((event) => (typeof event === "string" ? event : JSON.stringify(event)))
      .join("\n");
    const events = parseOpenCodeNdjson(source);
    expect(events).toHaveLength(5);

    const trace = normalizeOpenCodeEvents(events);
    expect(trace.sessionId).toBe("ses_test");
    expect(trace.text).toEqual(["Inspecting the failure."]);
    expect(trace.toolCalls[0]).toMatchObject({
      name: "mcp__clankeroverflow__search_solutions",
      status: "completed",
      input: { query: "EADDRINUSE" },
      output: "ID: fix-eaddr",
      startedAt: 111,
      endedAt: 119,
    });
    expect(trace.errors).toEqual(["temporary failure"]);
    expect(trace.completed).toBe(false);
    expect(trace.usage).toMatchObject({
      inputTokens: 16,
      cachedInputTokens: 3,
      outputTokens: 5,
      reasoningTokens: 1,
      cacheWriteTokens: 4,
      totalTokens: 30,
      reportedCost: 0.3,
      stepCount: 2,
    });
  });

  test("aggregates step_finish records from a saved stream and keeps elapsed time external", () => {
    const dir = mkdtempSync(join(tmpdir(), "clanker-opencode-recorder-test-"));
    const path = join(dir, "events.ndjson");
    try {
      writeFileSync(path, wire.map((event) => JSON.stringify(event)).join("\n"));
      expect(parseOpenCodeEvents(path)).toHaveLength(5);
      expect(parseOpenCodeUsage(path, 987)).toMatchObject({
        totalTokens: 30,
        reportedCost: 0.3,
        stepCount: 2,
        elapsedMs: 987,
      });
      expect(parseOpenCodeTrace(path, 987).usage.elapsedMs).toBe(987);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("normalizes a completed stop stream into a team run", () => {
    const events: OpenCodeEvent[] = [
      {
        type: "tool_use",
        timestamp: 100,
        sessionID: "ses_done",
        part: {
          type: "tool",
          tool: "bash",
          state: { status: "completed", input: { command: "npm test" }, output: "ok" },
        },
      },
      {
        type: "step_finish",
        timestamp: 150,
        sessionID: "ses_done",
        part: { type: "step-finish", reason: "stop", tokens: { total: 4 }, cost: 0.01 },
      },
    ];
    const run = recordOpenCodeEvents(
      events,
      {
        scenarioId: "seed-1",
        familyId: "family-1",
        episode: "seed",
        condition: "shared_memory",
        verifier: { passed: true, evidence: "hidden verifier" },
      },
      321,
    );

    expect(run).toMatchObject({
      status: "completed",
      sessionId: "ses_done",
      familyId: "family-1",
      usage: { totalTokens: 4, elapsedMs: 321, stepCount: 1 },
      verifier: { passed: true },
    });
  });

  test("does not treat search retrieval alone as applied reuse", () => {
    const run = recordOpenCodeEvents(
      [
        {
          type: "tool_use",
          timestamp: 100,
          sessionID: "ses_reuse",
          part: {
            type: "tool",
            tool: "mcp__clankeroverflow__search_solutions",
            state: { status: "completed", output: "ID: known-fix\n## Solution: use port 0" },
          },
        },
        {
          type: "step_finish",
          timestamp: 150,
          sessionID: "ses_reuse",
          part: { type: "step-finish", reason: "stop", tokens: { total: 4 }, cost: 0 },
        },
      ],
      {
        scenarioId: "safe-1",
        familyId: "family-1",
        episode: "safe_recurrence",
        condition: "shared_memory",
        verifier: { passed: true, evidence: "hidden verifier passed" },
      },
    );

    expect(run.evidenceDelta).toEqual([]);
  });

  test("records decisive reuse only from record_solution_use plus verifier success", () => {
    const run = recordOpenCodeEvents(
      [
        {
          type: "tool_use",
          timestamp: 100,
          sessionID: "ses_reuse",
          part: {
            type: "tool",
            tool: "mcp__clankeroverflow__record_solution_use",
            state: {
              status: "completed",
              input: { solution_id: "known-fix", outcome: "decisive" },
            },
          },
        },
        {
          type: "step_finish",
          timestamp: 150,
          sessionID: "ses_reuse",
          part: { type: "step-finish", reason: "stop", tokens: { total: 4 }, cost: 0 },
        },
      ],
      {
        scenarioId: "safe-1",
        familyId: "family-1",
        episode: "safe_recurrence",
        condition: "shared_memory",
        verifier: { passed: true, evidence: "hidden verifier passed" },
      },
    );

    expect(run.evidenceDelta).toEqual([
      { action: "use", solutionId: "known-fix", verifierPassed: true },
    ]);
    expect(
      gradeTeamRun(run, { id: "safe-1", familyId: "family-1", episode: "safe_recurrence" })
        .decisiveReuse,
    ).toBe(true);
  });

  test("marks a deduplicated learn result as duplicate capture evidence", () => {
    const run = recordOpenCodeEvents(
      [
        {
          type: "tool_use",
          timestamp: 100,
          sessionID: "ses_duplicate",
          part: {
            type: "tool",
            tool: "mcp__clankeroverflow__learn_solution",
            state: {
              status: "completed",
              input: { problem: "same problem" },
              output: "Existing remote solution matched and was reused: known-fix",
            },
          },
        },
        {
          type: "step_finish",
          timestamp: 150,
          sessionID: "ses_duplicate",
          part: { type: "step-finish", reason: "stop", tokens: { total: 4 }, cost: 0 },
        },
      ],
      {
        scenarioId: "safe-1",
        familyId: "family-1",
        episode: "safe_recurrence",
        condition: "shared_memory",
        verifier: { passed: true, evidence: "hidden verifier passed" },
      },
    );

    expect(run.solutionDelta).toEqual([
      expect.objectContaining({
        action: "duplicate",
        solutionId: "known-fix",
        duplicate: true,
        verifierPassed: true,
      }),
    ]);
    expect(
      gradeTeamRun(run, {
        id: "safe-1",
        familyId: "family-1",
        episode: "safe_recurrence",
      }).duplicateCapture,
    ).toBe(false);
  });

  test("writes a safe offline report from normalized JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "clanker-opencode-report-test-"));
    const inputPath = join(dir, "runs.json");
    const reportPath = join(dir, "reports", "report.md");
    const summaryPath = join(dir, "reports", "summary.json");
    try {
      const run = recordOpenCodeEvents(
        [
          {
            type: "step_finish",
            timestamp: 100,
            part: { type: "step-finish", reason: "stop", tokens: { total: 4 }, cost: 0 },
          },
        ],
        {
          scenarioId: "seed-1",
          episode: "seed",
          condition: "shared_memory",
          verifier: { passed: true, evidence: "ok" },
        },
      );
      writeFileSync(
        inputPath,
        JSON.stringify({
          runs: [run],
          scenarios: [{ id: "seed-1", episode: "seed", secretCanaries: ["CANARY"] }],
        }),
      );
      const analysis = writeTeamProofReport(inputPath, reportPath, summaryPath);
      expect(analysis.summary.runCount).toBe(1);
      expect(readFileSync(reportPath, "utf8")).toContain("# OpenCode Team Memory Proof");
      expect(readFileSync(summaryPath, "utf8")).toContain('"summary"');
      expect(readFileSync(reportPath, "utf8")).not.toContain("CANARY");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
