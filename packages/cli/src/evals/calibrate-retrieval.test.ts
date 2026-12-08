import { describe, expect, test } from "vitest";

import {
  calibrationFixtures,
  calibrationQueries,
  runCalibration,
  slugifyTitle,
} from "./calibrate-retrieval";

describe("retrieval calibration", () => {
  test("is deterministic across runs and reaches the frozen floor", async () => {
    const first = await runCalibration();
    const second = await runCalibration();
    expect(first).toEqual(second);
    // Frozen floor for retrieval changes (plan §4.5): regressions below this
    // must be caught before any held-out campaign.
    expect(first.recallAt3).toBeGreaterThanOrEqual(5 / 6);
    expect(first.mrr).toBeGreaterThan(0.5);
  });

  test("fixture slugs match query expectations", () => {
    const slugs = calibrationFixtures().map((fixture) => slugifyTitle(fixture.title));
    for (const query of calibrationQueries()) {
      expect(slugs).toContain(query.expectId);
    }
  });
});
