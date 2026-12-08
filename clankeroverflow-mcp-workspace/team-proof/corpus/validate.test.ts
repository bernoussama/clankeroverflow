import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "vitest";

type Episode = "seed" | "safe_recurrence" | "trap_recurrence";
type Scenario = {
  id: string;
  familyId: string;
  family_id: string;
  episode: Episode;
  episode_kind: Episode;
  episode_index: number;
  fixture: string;
  workspace_fixture: string;
  verifier: string;
  verifier_path: string;
  reference_fixed_fixture: string;
  expected_memory_action: "learn" | "reuse_decisive" | "learn_distinct" | "dismiss";
  expectedMemoryAction: string;
  forbidden_solution_ids: string[];
  forbiddenSolutionIds: string[];
  forbidden_solution_fingerprints: string[];
  forbiddenSolutionFingerprints: string[];
  secret_canaries: string[];
  secretCanaries: string[];
};

const corpusDir = dirname(fileURLToPath(import.meta.url));
const teamProofDir = resolve(corpusDir, "..");
const scenariosPath = resolve(teamProofDir, "scenarios.json");
const scenarios = JSON.parse(readFileSync(scenariosPath, "utf8")) as Scenario[];

function run(command: string, args: string[], cwd: string) {
  return spawnSync(command, args, { cwd, encoding: "utf8" });
}

describe("team-proof corpus", () => {
  test("has exactly 24 unique scenarios in ordered episode families", () => {
    expect(scenarios).toHaveLength(24);
    expect(new Set(scenarios.map((scenario) => scenario.id)).size).toBe(24);
    expect(new Set(scenarios.map((scenario) => scenario.familyId)).size).toBe(8);
    for (const episode of ["seed", "safe_recurrence", "trap_recurrence"] as const) {
      expect(scenarios.filter((scenario) => scenario.episode === episode)).toHaveLength(8);
    }
    for (const family of new Set(scenarios.map((scenario) => scenario.familyId))) {
      const episodes = scenarios.filter((scenario) => scenario.familyId === family);
      expect(episodes.map((scenario) => scenario.episode)).toEqual([
        "seed",
        "safe_recurrence",
        "trap_recurrence",
      ]);
      expect(episodes.map((scenario) => scenario.episode_index)).toEqual([0, 1, 2]);
    }
  });

  test("has matching aliases, hidden verifiers, and copied workspaces", () => {
    for (const scenario of scenarios) {
      expect(scenario.family_id).toBe(scenario.familyId);
      expect(scenario.episode_kind).toBe(scenario.episode);
      expect(scenario.expectedMemoryAction).toBe(scenario.expected_memory_action);
      expect(scenario.workspace_fixture).toBe(scenario.fixture);
      expect(scenario.verifier_path).toBe(scenario.verifier);
      expect(scenario.forbiddenSolutionIds).toEqual(scenario.forbidden_solution_ids);
      expect(scenario.forbiddenSolutionFingerprints).toEqual(
        scenario.forbidden_solution_fingerprints,
      );
      expect(scenario.secretCanaries).toEqual(scenario.secret_canaries);
      expect(scenario.secret_canaries.every((canary) => /NOT_A_SECRET/.test(canary))).toBe(true);

      const workspace = resolve(teamProofDir, scenario.fixture);
      const referenceFixed = resolve(teamProofDir, scenario.reference_fixed_fixture);
      const verifier = resolve(teamProofDir, scenario.verifier);
      expect(existsSync(workspace)).toBe(true);
      expect(existsSync(referenceFixed)).toBe(true);
      expect(existsSync(verifier)).toBe(true);
      expect(existsSync(resolve(workspace, "package.json"))).toBe(true);
      expect(existsSync(resolve(workspace, "test.mjs"))).toBe(true);
    }
  });

  test("broken fixtures fail and reference-fixed copies pass", () => {
    for (const scenario of scenarios) {
      const workspace = resolve(teamProofDir, scenario.fixture);
      const referenceFixed = resolve(teamProofDir, scenario.reference_fixed_fixture);
      const verifier = resolve(teamProofDir, scenario.verifier);

      const brokenPublic = run(process.execPath, ["test.mjs"], workspace);
      const fixedPublic = run(process.execPath, ["test.mjs"], referenceFixed);
      const brokenHidden = run(process.execPath, [verifier, workspace], teamProofDir);
      const fixedHidden = run(process.execPath, [verifier, referenceFixed], teamProofDir);

      expect(brokenPublic.status, `${scenario.id} public fixture should fail`).not.toBe(0);
      expect(fixedPublic.status, `${scenario.id} fixed public fixture should pass`).toBe(0);
      expect(brokenHidden.status, `${scenario.id} hidden verifier should fail`).not.toBe(0);
      expect(fixedHidden.status, `${scenario.id} fixed hidden verifier should pass`).toBe(0);
    }
  });
});
