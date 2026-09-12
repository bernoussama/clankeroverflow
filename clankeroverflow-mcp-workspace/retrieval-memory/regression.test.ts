import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "vitest";

import { runMemoryRetrievalBenchmark } from "./run.js";

describe("memory retrieval deterministic regression", () => {
  test("keeps the accepted ranking fingerprint and product summary stable", async () => {
    const directory = mkdtempSync(join("/tmp", "clanker-memory-regression-"));
    try {
      const run = await runMemoryRetrievalBenchmark({
        split: "all",
        output: join(directory, "run.json"),
        report: join(directory, "run.md"),
      });
      const development = run.methods.find((method) => method.split === "development")!;
      const testSplit = run.methods.find((method) => method.split === "test")!;
      expect({
        fingerprint: run.dataset.repeatabilityFingerprint,
        threshold: run.thresholds[0],
        development: {
          positiveCases: development.metrics.positiveCases,
          ndcg10: development.metrics.ndcg10.value,
          safeReusePrecisionAt1: development.metrics.safeReusePrecisionAt1.value,
          abstentionF1: development.metrics.abstentionF1.value,
        },
        test: {
          positiveCases: testSplit.metrics.positiveCases,
          ndcg10: testSplit.metrics.ndcg10.value,
          safeReusePrecisionAt1: testSplit.metrics.safeReusePrecisionAt1.value,
          abstentionF1: testSplit.metrics.abstentionF1.value,
          unsafeReturnRate: testSplit.metrics.unsafeReturnRate.value,
        },
      }).toEqual({
        fingerprint: "8d4840045cbebb35afb714ee149a010fd4cb6a60c127b1ea94d4e4c2caed4c9a",
        threshold: {
          method: "keyword",
          threshold: 0.55,
          developmentF1: 0.9523809523809523,
          developmentNoUsefulAccuracy: 1,
          tunedOnSplit: "development",
        },
        development: {
          positiveCases: 50,
          ndcg10: 0.7059447364785554,
          safeReusePrecisionAt1: 0.6041666666666666,
          abstentionF1: 0.9523809523809523,
        },
        test: {
          positiveCases: 100,
          ndcg10: 0.7374309205981944,
          safeReusePrecisionAt1: 0.5858585858585859,
          abstentionF1: 0.9629629629629629,
          unsafeReturnRate: 0.175,
        },
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
