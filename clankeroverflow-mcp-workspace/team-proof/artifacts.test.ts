import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "vitest";

import { assertNoSensitiveArtifacts, findSensitiveArtifacts } from "./artifacts.js";

describe("team benchmark artifact safety", () => {
  test("reports the file and class without returning matched values", () => {
    const root = mkdtempSync(join(tmpdir(), "clanker-team-artifacts-"));
    mkdirSync(join(root, "runs"));
    const secret = "clk_bench_obviously_fake_secret_value_123456";
    const canary = "CLANKER_BENCH_CANARY_NOT_A_REAL_SECRET";
    writeFileSync(join(root, "runs", "run.ndjson"), `${secret}\n${canary}\n`);

    const findings = findSensitiveArtifacts(root, {
      knownSecrets: [secret],
      canaries: [canary],
    });
    expect(findings).toEqual(
      expect.arrayContaining([
        { path: "runs/run.ndjson", kind: "known_secret" },
        { path: "runs/run.ndjson", kind: "canary" },
        { path: "runs/run.ndjson", kind: "credential_pattern" },
      ]),
    );
    expect(JSON.stringify(findings)).not.toContain(secret);
    expect(JSON.stringify(findings)).not.toContain(canary);
  });

  test("accepts redacted reports and rejects credential-shaped output", () => {
    const root = mkdtempSync(join(tmpdir(), "clanker-team-artifacts-"));
    writeFileSync(join(root, "summary.json"), '{"apiKey":"<redacted>"}\n');
    expect(() => assertNoSensitiveArtifacts(root)).not.toThrow();

    writeFileSync(join(root, "report.md"), "Authorization: Bearer abcdefghijklmnop\n");
    expect(() => assertNoSensitiveArtifacts(root)).toThrow(
      "Sensitive benchmark artifact content detected",
    );
  });
});
