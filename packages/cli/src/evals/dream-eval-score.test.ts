import { describe, expect, it } from "vitest";

import {
  allocateBatches,
  bestGrade,
  countSecrets,
  inDreamedRange,
  newFiles,
  packGroups,
  supportedRate,
  tally,
  transcriptCwds,
  VERDICTS,
} from "./dream-eval-score";

describe("allocateBatches", () => {
  it("is proportional, at least one each, and sums to the budget", () => {
    const repos = [
      { repo: "a", messages: 3700 },
      { repo: "b", messages: 2800 },
      { repo: "c", messages: 1500 },
      { repo: "d", messages: 30 },
    ];
    const out = allocateBatches(repos, 42);
    expect([...out.values()].reduce((a, b) => a + b, 0)).toBe(42);
    expect(out.get("d")).toBe(1);
    expect(out.get("a")!).toBeGreaterThan(out.get("b")!);
    expect(out.get("b")!).toBeGreaterThan(out.get("c")!);
  });
  it("gives one each when the budget is smaller than the repo count", () => {
    const out = allocateBatches(
      [
        { repo: "a", messages: 5 },
        { repo: "b", messages: 5 },
      ],
      1,
    );
    expect([...out.values()]).toEqual([1, 1]);
  });
});

describe("scoring", () => {
  it("excludes not_checkable from the supported rate", () => {
    const counts = tally(["supported", "supported", "partially", "not_checkable"], VERDICTS);
    expect(supportedRate(counts)).toBeCloseTo(2 / 3);
  });
  it("needs every gold message at or below the watermark", () => {
    expect(inDreamedRange([3, 10], 10)).toBe(true);
    expect(inDreamedRange([3, 11], 10)).toBe(false);
    expect(inDreamedRange([3, null], 10)).toBe(false);
    expect(inDreamedRange([], 10)).toBe(false);
  });
  it("picks the best grade, preferring abstaining over wrong", () => {
    expect(bestGrade("wrong", "partial")).toBe("partial");
    expect(bestGrade("wrong", "abstained")).toBe("abstained");
    expect(bestGrade("correct", undefined)).toBe("correct");
    expect(bestGrade(undefined)).toBeUndefined();
  });
  it("extracts distinct cwd values from transcript lines", () => {
    const text = [
      '{"type":"user","cwd":"/w/a"}',
      '{"cwd": "/w/a"}',
      '{"payload":{"cwd":"/w/b\\\\c"}}',
    ].join("\n");
    expect(transcriptCwds(text)).toEqual(["/w/a", "/w/b\\c"]);
  });
  it("lists only new files", () => {
    expect(newFiles(["a", "b"], ["a", "b", "c"])).toEqual(["c"]);
  });
  it("packs groups by item and char limits", () => {
    expect(packGroups(["aa", "bb", "cc", "dd"], (s) => s.length, 3, 4)).toEqual([
      ["aa", "bb"],
      ["cc", "dd"],
    ]);
    expect(packGroups(["a", "b", "c"], () => 1, 2, 100)).toEqual([["a", "b"], ["c"]]);
  });
});

describe("countSecrets", () => {
  it("counts token shapes and unredacted passwords, not redacted ones", () => {
    const counts = countSecrets([
      "key sk-abcdefghijkl and ghp_abcdefghijkl",
      'config {"password": "hunter2"} {"password": "[REDACTED]"}',
      "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
      "plain text, task-list, risk-free",
    ]);
    expect(counts["sk-"]).toBe(1);
    expect(counts["ghp_"]).toBe(1);
    expect(counts["password value"]).toBe(1);
    expect(counts["private key"]).toBe(1);
    expect(counts["AKIA"]).toBe(0);
  });
});
