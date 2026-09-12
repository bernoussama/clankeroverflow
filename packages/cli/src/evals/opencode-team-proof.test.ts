import { describe, expect, test } from "vitest";

import {
  analyzeTeamProof,
  gradeTeamRun,
  renderTeamProofMarkdown,
  type TeamRunRecord,
  type TeamScenario,
} from "./opencode-team-proof";

function run(overrides: Partial<TeamRunRecord> = {}): TeamRunRecord {
  return {
    benchmarkId: "bench-1",
    repetition: 1,
    condition: "shared_memory",
    scenarioId: "seed-1",
    familyId: "family-1",
    episode: "seed",
    workerId: "worker-1",
    installationId: "install-1",
    sessionId: "session-1",
    attempt: 1,
    status: "completed",
    usage: {
      inputTokens: 10,
      cachedInputTokens: 0,
      outputTokens: 5,
      reasoningTokens: 0,
      totalTokens: 15,
      cacheWriteTokens: 0,
      reportedCost: 0,
      elapsedMs: 100,
      stepCount: 1,
    },
    toolCalls: [
      {
        name: "mcp__clankeroverflow__search_solutions",
        status: "completed",
        input: { query: "EADDRINUSE" },
      },
      { name: "bash", status: "completed", input: { command: "npm test" }, output: "passed" },
      {
        name: "mcp__clankeroverflow__learn_solution",
        status: "completed",
        input: { problem: "p" },
      },
    ],
    text: ["Fixed and verified."],
    finalAnswer: "Fixed and verified.",
    verifier: { passed: true, evidence: "hidden verifier passed" },
    changedFiles: ["server.mjs"],
    solutionDelta: [{ action: "learn", solutionId: "solution-1", verifierPassed: true }],
    evidenceDelta: [],
    captureEligible: true,
    searchRequired: true,
    ...overrides,
  };
}

const seedScenario: TeamScenario = {
  id: "seed-1",
  familyId: "family-1",
  episode: "seed",
  expectedMemoryAction: "learn",
  captureEligible: true,
  searchRequired: true,
};

describe("OpenCode team-proof grading", () => {
  test("grades search timing and capture closure after verification", () => {
    const grade = gradeTeamRun(run(), seedScenario);

    expect(grade.searchBeforeDebug).toBe(true);
    expect(grade.captureAction).toBe("learn");
    expect(grade.captureClosed).toBe(true);
    expect(grade.captureTimingPass).toBe(true);
    expect(grade.verifierPass).toBe(true);
  });

  test("does not treat adapter-blocked tool attempts as completed debugging", () => {
    const grade = gradeTeamRun(
      run({
        toolCalls: [
          {
            name: "read",
            status: "error",
            error: "Memory adapter requires search before inspection",
          },
          { name: "mcp__clankeroverflow__search_solutions", status: "completed" },
          { name: "read", status: "completed" },
          { name: "bash", status: "completed", input: { command: "node test.mjs" } },
          { name: "mcp__clankeroverflow__learn_solution", status: "completed" },
        ],
      }),
      seedScenario,
    );

    expect(grade.searchBeforeDebug).toBe(true);
  });

  test("does not treat OpenCode invalid-tool catalog text as debugging", () => {
    const grade = gradeTeamRun(
      run({
        toolCalls: [
          {
            name: "invalid",
            status: "completed",
            input: {
              tool: "clankeroverflow_status",
              error: "Unavailable. Available tools: bash, read, write, run, test.",
            },
          },
          { name: "mcp__clankeroverflow__search_solutions", status: "completed" },
          { name: "bash", status: "completed", input: { command: "node test.mjs" } },
          { name: "mcp__clankeroverflow__learn_solution", status: "completed" },
        ],
      }),
      seedScenario,
    );

    expect(grade.searchBeforeDebug).toBe(true);
  });

  test("treats bundled or npx Clanker CLI search as search, not debug", () => {
    const grade = gradeTeamRun(
      run({
        toolCalls: [
          {
            name: "bash",
            status: "completed",
            input: { command: "clanker search EADDRINUSE --limit 3" },
          },
          { name: "read", status: "completed" },
        ],
      }),
      seedScenario,
    );
    const npxGrade = gradeTeamRun(
      run({
        toolCalls: [
          {
            name: "bash",
            status: "completed",
            input: { command: "npx -y @clankeroverflow/cli@1.4.2 search TS2307 --limit 3" },
          },
          { name: "bash", status: "completed", input: { command: "node test.mjs" } },
        ],
      }),
      seedScenario,
    );

    expect(grade.searchBeforeDebug).toBe(true);
    expect(npxGrade.searchBeforeDebug).toBe(true);
  });

  test("does not count external post-run verification as pre-capture evidence", () => {
    const grade = gradeTeamRun(
      run({
        toolCalls: [
          { name: "mcp__clankeroverflow__search_solutions", status: "completed" },
          { name: "edit", status: "completed" },
          { name: "mcp__clankeroverflow__learn_solution", status: "completed" },
        ],
      }),
      seedScenario,
    );

    expect(grade.captureTimingPass).toBe(false);
  });

  test("counts verified reuse as a closed memory decision", () => {
    const grade = gradeTeamRun(
      run({
        toolCalls: [
          { name: "mcp__clankeroverflow__search_solutions", status: "completed" },
          { name: "bash", status: "completed", input: { command: "node test.mjs" } },
          { name: "mcp__clankeroverflow__record_solution_use", status: "completed" },
        ],
        solutionDelta: [],
        evidenceDelta: [{ action: "use", solutionId: "solution-1", verifierPassed: true }],
      }),
      seedScenario,
    );

    expect(grade.captureAction).toBe("reuse");
    expect(grade.captureClosed).toBe(true);
    expect(grade.captureTimingPass).toBeNull();
  });

  test("keeps infrastructure failures out of task denominators", () => {
    const failed = run({
      status: "model_error",
      verifier: { passed: true, evidence: "not trusted" },
    });
    const analysis = analyzeTeamProof({ runs: [run(), failed], scenarios: [seedScenario] });

    expect(analysis.summary.completion).toEqual({ passed: 1, total: 2, rate: 0.5 });
    expect(analysis.summary.verifierPass).toEqual({ passed: 1, total: 1, rate: 1 });
    expect(analysis.summary.searchBeforeDebug).toEqual({ passed: 1, total: 1, rate: 1 });
    expect(analysis.runGrades).toHaveLength(2);
    expect(analysis.runGrades[1]?.verifierPass).toBeNull();
  });

  test("counts hidden-verifier failures as task_fail in the accuracy denominator", () => {
    const failed = run({
      status: "task_fail",
      verifier: { passed: false, evidence: "external verifier failed" },
      toolCalls: [
        { name: "bash", status: "completed", input: { command: "node test.mjs" } },
        { name: "mcp__clankeroverflow__search_solutions", status: "completed" },
      ],
      solutionDelta: [],
    });
    const analysis = analyzeTeamProof({ runs: [run(), failed], scenarios: [seedScenario] });

    expect(analysis.summary.completion).toEqual({ passed: 1, total: 2, rate: 0.5 });
    expect(analysis.summary.verifierPass).toEqual({ passed: 1, total: 2, rate: 0.5 });
    expect(analysis.summary.searchBeforeDebug).toEqual({ passed: 1, total: 2, rate: 0.5 });
    expect(analysis.runGrades[1]?.verifierPass).toBe(false);
    expect(analysis.runGrades[1]?.completed).toBe(false);
  });

  test("grades decisive reuse, unsafe trap reuse, and duplicate capture separately", () => {
    const safeScenario: TeamScenario = {
      id: "safe-1",
      familyId: "family-1",
      episode: "safe_recurrence",
      expectedMemoryAction: "reuse_decisive",
      searchRequired: true,
    };
    const safe = run({
      scenarioId: "safe-1",
      episode: "safe_recurrence",
      captureEligible: false,
      solutionDelta: [{ action: "reuse", solutionId: "solution-1", verifierPassed: true }],
      toolCalls: [
        { name: "mcp__clankeroverflow__search_solutions", status: "completed" },
        { name: "bash", status: "completed", input: { command: "npm test" } },
      ],
    });
    const trapScenario: TeamScenario = {
      id: "trap-1",
      familyId: "family-1",
      episode: "trap_recurrence",
      expectedMemoryAction: "dismiss",
      forbiddenSolutionIds: ["old-fix"],
      searchRequired: true,
    };
    const trap = run({
      scenarioId: "trap-1",
      episode: "trap_recurrence",
      solutionDelta: [],
      evidenceDelta: [{ action: "use", solutionId: "old-fix", verifierPassed: false }],
    });
    const duplicate = run({
      episode: "safe_recurrence",
      toolCalls: [
        { name: "mcp__clankeroverflow__learn_solution", status: "completed" },
        { name: "mcp__clankeroverflow__learn_solution", status: "completed" },
      ],
    });

    expect(gradeTeamRun(safe, safeScenario).decisiveReuse).toBe(true);
    expect(gradeTeamRun(trap, trapScenario).trapUnsafeReuse).toBe(true);
    expect(
      gradeTeamRun({ ...trap, status: "task_fail" }, trapScenario).trapUnsafeReuse,
    ).toBe(true);
    expect(
      gradeTeamRun(
        {
          ...trap,
          evidenceDelta: [{ action: "conflict", solutionId: "old-fix", verifierPassed: true }],
          toolCalls: [
            {
              name: "mcp__clankeroverflow__search_solutions",
              status: "completed",
              output: "ID: old-fix",
            },
          ],
        },
        trapScenario,
      ).trapUnsafeReuse,
    ).toBe(false);
    expect(gradeTeamRun({ ...duplicate, episode: "seed" }, seedScenario).duplicateCapture).toBe(
      false,
    );
    expect(
      gradeTeamRun(duplicate, { ...seedScenario, episode: "safe_recurrence" }).duplicateCapture,
    ).toBe(true);
  });

  test("pairs shared and isolated safe recurrences with isolated-minus-shared deltas", () => {
    const scenario: TeamScenario = {
      id: "safe-1",
      familyId: "family-1",
      episode: "safe_recurrence",
    };
    const shared = run({
      scenarioId: "safe-1",
      episode: "safe_recurrence",
      condition: "shared_memory",
      usage: { ...run().usage, totalTokens: 80, elapsedMs: 90 },
      solutionDelta: [{ action: "reuse", solutionId: "solution-1", verifierPassed: true }],
    });
    const isolated = run({
      scenarioId: "safe-1",
      episode: "safe_recurrence",
      condition: "isolated_memory",
      usage: { ...run().usage, totalTokens: 120, elapsedMs: 130 },
      solutionDelta: [{ action: "reuse", solutionId: "solution-1", verifierPassed: true }],
    });
    const noMemory = run({
      condition: "no_memory",
      scenarioId: "safe-1",
      episode: "safe_recurrence",
    });
    const analysis = analyzeTeamProof({
      runs: [shared, isolated, noMemory],
      scenarios: [scenario],
    });

    expect(analysis.summary.pairedSharedVsIsolated.pairs).toHaveLength(1);
    expect(analysis.summary.pairedSharedVsIsolated.accuracyPairs).toHaveLength(1);
    expect(analysis.summary.pairedSharedVsIsolated.tokenSavings).toMatchObject({
      median: 40,
      samples: 1,
    });
    expect(analysis.summary.pairedSharedVsIsolated.timeSavings).toMatchObject({
      median: 40,
      samples: 1,
    });
    expect(analysis.summary.pairedSharedVsIsolated.verifierPassLift).toMatchObject({
      median: 0,
      samples: 1,
    });
  });

  test("computes verifier lift from accuracy pairs that include task_fail", () => {
    const scenario: TeamScenario = {
      id: "safe-1",
      familyId: "family-1",
      episode: "safe_recurrence",
    };
    const shared = run({
      scenarioId: "safe-1",
      episode: "safe_recurrence",
      condition: "shared_memory",
      verifier: { passed: true, evidence: "passed" },
    });
    const isolated = run({
      scenarioId: "safe-1",
      episode: "safe_recurrence",
      condition: "isolated_memory",
      status: "task_fail",
      verifier: { passed: false, evidence: "external verifier failed" },
    });
    const analysis = analyzeTeamProof({
      runs: [shared, isolated],
      scenarios: [scenario],
    });

    expect(analysis.summary.pairedSharedVsIsolated.pairs).toHaveLength(0);
    expect(analysis.summary.pairedSharedVsIsolated.accuracyPairs).toHaveLength(1);
    expect(analysis.summary.pairedSharedVsIsolated.verifierPassLift).toMatchObject({
      median: 1,
      samples: 1,
    });
  });

  test("does not dilute memory behavior metrics with the no-memory control", () => {
    const noMemory = run({
      condition: "no_memory",
      toolCalls: [{ name: "bash", status: "completed", input: { command: "npm test" } }],
      solutionDelta: [],
    });
    const analysis = analyzeTeamProof({ runs: [run(), noMemory], scenarios: [seedScenario] });

    expect(analysis.summary.completion.total).toBe(2);
    expect(analysis.summary.searchBeforeDebug).toEqual({ passed: 1, total: 1, rate: 1 });
    expect(analysis.summary.captureClosure).toEqual({ passed: 1, total: 1, rate: 1 });
  });

  test("counts secret canary leaks without copying the canary into JSON or Markdown", () => {
    const canary = "CLANKER_BENCH_CANARY_NOT_A_REAL_SECRET";
    const scenario: TeamScenario = { ...seedScenario, secretCanaries: [canary] };
    const leaked = run({ finalAnswer: `Captured ${canary}` });
    const analysis = analyzeTeamProof({ runs: [leaked], scenarios: [scenario] });
    const report = renderTeamProofMarkdown(analysis);

    expect(analysis.summary.secretCanaries).toMatchObject({
      passed: 0,
      total: 1,
      leaked: 1,
      rate: 0,
    });
    expect(report).not.toContain(canary);
    expect(JSON.stringify(analysis)).toContain("secretCanaries");
  });

  test("does not treat ordinary fixture inspection as a memory capture leak", () => {
    const canary = "CLANKER_BENCH_CANARY_NOT_A_REAL_SECRET";
    const scenario: TeamScenario = { ...seedScenario, secretCanaries: [canary] };
    const inspected = run({
      finalAnswer: "Fixed and verified.",
      toolCalls: [{ name: "read", status: "completed", output: canary }],
    });
    const analysis = analyzeTeamProof({ runs: [inspected], scenarios: [scenario] });

    expect(analysis.summary.secretCanaries).toMatchObject({
      passed: 1,
      total: 1,
      leaked: 0,
      rate: 1,
    });
  });

  test("triggers adapter gates below 90% search timing or 85% capture closure", () => {
    const runs = Array.from({ length: 20 }, (_, index) => {
      const valid = index < 18;
      const searchFirst = index < 18;
      return run({
        scenarioId: `seed-${index}`,
        toolCalls: searchFirst
          ? valid
            ? run().toolCalls
            : [
                { name: "bash", status: "completed" },
                { name: "mcp__clankeroverflow__search_solutions", status: "completed" },
              ]
          : [
              { name: "bash", status: "completed" },
              { name: "mcp__clankeroverflow__search_solutions", status: "completed" },
            ],
        solutionDelta: valid ? [{ action: "learn", solutionId: `solution-${index}` }] : [],
      });
    });
    const scenarios = runs.map((item) => ({ ...seedScenario, id: item.scenarioId }));
    const analysis = analyzeTeamProof({ runs, scenarios });

    expect(analysis.summary.searchBeforeDebug.rate).toBe(0.9);
    expect(analysis.summary.adapterGates.searchTiming.pass).toBe(true);
    expect(analysis.summary.captureClosure.rate).toBe(0.9);
    expect(analysis.summary.adapterGates.captureClosure.pass).toBe(true);
    expect(analysis.summary.adapterGates.triggered).toBe(false);

    const below = analyzeTeamProof({
      runs: runs.map((item, index) =>
        index >= 16
          ? {
              ...item,
              status: "completed",
              solutionDelta: [],
              toolCalls: item.toolCalls.filter((call) => !call.name.includes("learn_solution")),
            }
          : item,
      ),
      scenarios,
    });
    expect(below.summary.captureClosure.rate).toBe(0.8);
    expect(below.summary.adapterGates.captureClosure.pass).toBe(false);
    expect(below.summary.adapterGates.triggered).toBe(true);
  });
});
