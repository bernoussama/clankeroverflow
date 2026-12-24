import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "vitest";

import {
  createBenchmarkCredentials,
  hashApiKey,
  parseProvisionOptions,
  publicCredentials,
} from "./provision.js";
import { loadCredentials } from "./run.js";

describe("team benchmark provisioning", () => {
  test("creates distinct expiring installation credentials", () => {
    const credentials = createBenchmarkCredentials(
      "pilot-1",
      8,
      24,
      new Date("2026-08-12T00:00:00.000Z"),
    );

    expect(credentials.workspaceId).toMatch(/^bench-ws-/);
    expect(credentials.expiresAt).toBe("2026-08-13T00:00:00.000Z");
    expect(credentials.workers).toHaveLength(8);
    expect(new Set(credentials.workers.map((worker) => worker.installationId)).size).toBe(8);
    expect(new Set(credentials.workers.map((worker) => worker.apiKey)).size).toBe(8);
    expect(credentials.workers.every((worker) => worker.apiKey.startsWith("clk_bench_"))).toBe(
      true,
    );
    expect(Object.keys(credentials.repetitions)).toEqual(["1", "2", "3"]);
    expect(
      new Set(Object.values(credentials.repetitions).map((item) => item.workspaceId)).size,
    ).toBe(3);
    expect(
      new Set(
        Object.values(credentials.repetitions).flatMap((item) =>
          item.workers.map((worker) => worker.installationId),
        ),
      ).size,
    ).toBe(24);
  });

  test("removes raw keys from printable metadata", () => {
    const credentials = createBenchmarkCredentials("pilot-2", 3, 1);
    const printable = JSON.stringify(publicCredentials(credentials));

    for (const worker of credentials.workers) expect(printable).not.toContain(worker.apiKey);
    for (const repetition of Object.values(credentials.repetitions)) {
      for (const worker of repetition.workers) expect(printable).not.toContain(worker.apiKey);
    }
    expect(publicCredentials(credentials).workers[0]?.installationId).toBe(
      credentials.workers[0]?.installationId,
    );
  });

  test("uses Better Auth's base64url SHA-256 storage format", () => {
    expect(hashApiKey("clk_bench_example")).toBe("ioTHu812zQ3M_h9pXwdMAlF5yPSzKKRgB3BIQM1_4Tw");
  });

  test("matches the live runner's repetition-isolation credential contract", () => {
    const root = mkdtempSync(join(tmpdir(), "clanker-team-credentials-"));
    const path = join(root, "credentials.json");
    const credentials = createBenchmarkCredentials("pilot-round-trip", 8, 24);
    writeFileSync(path, JSON.stringify(credentials));

    const loaded = loadCredentials(path);
    expect(Object.keys(loaded.repetitions ?? {})).toEqual(["1", "2", "3"]);
    expect(loaded.repetitions?.["2"]?.workers).toHaveLength(8);
  });

  test("parses safe defaults and rejects incomplete input", () => {
    expect(
      parseProvisionOptions(["--benchmark-id", "pilot", "--output", "/tmp/keys.json"]),
    ).toMatchObject({ workerCount: 8, ttlHours: 24 });
    expect(() => parseProvisionOptions(["--benchmark-id", "pilot"])).toThrow(
      "--benchmark-id and --output are required",
    );
  });
});
