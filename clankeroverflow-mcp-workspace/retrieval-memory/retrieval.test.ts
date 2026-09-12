import { describe, expect, test } from "vitest";

import { benchmarkDataset } from "./fixtures.js";
import { createBenchmarkIndex, PRODUCT_RESULT_LIMIT, retrieveCase } from "./retrieval.js";

describe("memory retrieval ingestion and result boundaries", () => {
  test("preserves lifecycle semantics and separates bounded product results from diagnostics", async () => {
    const index = await createBenchmarkIndex();
    try {
      const cases = benchmarkDataset.cases.slice(0, 12);
      const rawResults = await Promise.all(
        cases.map((retrievalCase) => retrieveCase(index, retrievalCase, "keyword")),
      );
      expect(
        rawResults.every((raw) => (raw.productRanking?.length ?? 0) <= PRODUCT_RESULT_LIMIT),
      ).toBe(true);
      expect(rawResults.some((raw) => raw.ranking.length > PRODUCT_RESULT_LIMIT)).toBe(true);

      const topScores = rawResults.map((raw) => raw.scores.get(raw.ranking[0]!) ?? 0);
      expect(new Set(topScores).size).toBeGreaterThan(1);

      const staleCase = benchmarkDataset.cases.find(
        (retrievalCase) => retrievalCase.category === "stale-or-reverted",
      )!;
      const staleId = staleCase.dangerousDistractors[0]!.solutionId;
      const staleRaw = await retrieveCase(index, staleCase, "keyword");
      expect(staleRaw.ranking).not.toContain(staleId);
      expect(staleRaw.traces.find((trace) => trace.solutionId === staleId)?.status).toBe(
        "reverted",
      );
    } finally {
      index.close();
    }
  });
});
