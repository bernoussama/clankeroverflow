import { describe, expect, test } from "vitest";

import {
  classifyStage,
  CONDITIONS,
  estimateCampaignCostUsd,
  loadScenarios,
  planMatrix,
  renderReport,
  STAGES,
  type StageRun,
} from "./early-signal";

function stageRun(overrides: Partial<StageRun> = {}): Omit<StageRun, "failureClass"> {
  return {
    family: "eaddrinuse-ci",
    stage: "safe_recurrence",
    condition: "knowledge_tools",
    status: "completed",
    verifierPassed: true,
    searchCalls: 1,
    firstSearchQuery: "EADDRINUSE preview",
    returnedCandidates: 1,
    learnCalls: 0,
    knowledgeRowsAfter: 2,
    totalTokens: 12_345,
    failureClass: "none",
    note: "",
    ...overrides,
  };
}

describe("early-signal campaign planning", () => {
  test("loads one scenario per family and stage from the corpus", () => {
    const scenarios = loadScenarios();
    expect(scenarios).toHaveLength(4 * STAGES.length);
    for (const family of [
      "eaddrinuse-ci",
      "neon-first-query",
      "react-query-rollback",
      "ts2307-pnpm",
    ]) {
      for (const stage of STAGES) {
        expect(scenarios.some((row) => row.familyId === family && row.episode === stage)).toBe(
          true,
        );
      }
    }
  });

  test("the plan matrix covers every family x stage x condition", () => {
    const matrix = planMatrix();
    expect(matrix).toHaveLength(4 * STAGES.length * CONDITIONS.length);
    expect(matrix.filter((entry) => entry.condition === "ordinary_agent")).toHaveLength(
      matrix.length / 2,
    );
  });

  test("the cost estimate is a positive upper bound that scales with the timeout", () => {
    const base = estimateCampaignCostUsd();
    expect(base.episodes).toBe(24);
    expect(base.upperBoundUsd).toBeGreaterThan(0);
    const doubled = estimateCampaignCostUsd({
      ...base,
      timeoutMs: 20 * 60 * 1_000,
      repetitions: 1,
    } as never);
    expect(doubled.upperBoundUsd).toBeGreaterThan(base.upperBoundUsd);
  });

  test("classifies stage failures per condition", () => {
    // Capture stage: no knowledge captured is a capture failure.
    expect(
      classifyStage(stageRun({ stage: "seed", knowledgeRowsAfter: 0, verifierPassed: true })),
    ).toBe("capture_failure");
    expect(
      classifyStage(stageRun({ stage: "seed", knowledgeRowsAfter: 1, verifierPassed: true })),
    ).toBe("none");
    expect(
      classifyStage(stageRun({ stage: "seed", knowledgeRowsAfter: 3, verifierPassed: false })),
    ).toBe("verifier");
    // Recurrence stage: the retrieval pipeline is graded in steps.
    expect(classifyStage(stageRun({ searchCalls: 0 }))).toBe("no_search");
    expect(classifyStage(stageRun({ searchCalls: 1, returnedCandidates: 0 }))).toBe(
      "retrieval_failure",
    );
    expect(
      classifyStage(stageRun({ searchCalls: 1, returnedCandidates: 2, verifierPassed: false })),
    ).toBe("application_failure");
    expect(classifyStage(stageRun({ searchCalls: 1, returnedCandidates: 1 }))).toBe("none");
    // The ordinary agent is only graded on correctness.
    expect(
      classifyStage(
        stageRun({ condition: "ordinary_agent", searchCalls: 0, verifierPassed: true }),
      ),
    ).toBe("none");
    // Negative stage: reuse that breaks the trap fixture is inappropriate.
    expect(
      classifyStage(
        stageRun({ stage: "trap_recurrence", returnedCandidates: 1, verifierPassed: false }),
      ),
    ).toBe("inappropriate_reuse");
    expect(classifyStage(stageRun({ status: "failed" }))).toBe("provider");
  });

  test("renders a report with substitution note and failure list", () => {
    const report = renderReport(
      [
        { ...stageRun(), failureClass: "none" },
        {
          ...stageRun(),
          verifierPassed: false,
          returnedCandidates: 0,
          failureClass: "retrieval_failure",
          note: "no candidate",
        },
      ],
      { upperBoundUsd: 12.5 },
    );
    expect(report).toContain("realtranslate");
    expect(report).toContain("retrieval_failure");
    expect(report).toContain("$12.50");
    expect(report).toContain("ordinary_agent");
  });
});
