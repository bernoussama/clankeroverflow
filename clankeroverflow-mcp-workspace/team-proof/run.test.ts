import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "vitest";

import {
  CONDITIONS,
  checkpointPathForRun,
  FAMILIES,
  HETZNER_MODEL,
  MAX_CONCURRENCY,
  MODES,
  OPENCODE_MODEL,
  OPENROUTER_MODEL,
  OPENROUTER_VARIANT,
  SECOND_OPENROUTER_MODEL,
  SECOND_OPENROUTER_VARIANT,
  TOTAL_EPISODES,
  attemptWorkspaceForEntry,
  buildSchedule,
  dockerCommandForEpisode,
  dockerCommandForMemoryAction,
  isRetryableModelFailure,
  latinSquareConditionOrder,
  removeTimedOutContainer,
  parseOptions,
  probeInitialProvider,
  readMemoryCandidate,
  readCheckpoint,
  redactSecrets,
  retryDelayMs,
  runTeamProof,
  runWithRetries,
  shouldDeferSharedSeedPersist,
} from "./run.js";

describe("team-proof orchestration", () => {
  test("creates 216 episodes with Latin-square condition order and wave barriers", () => {
    const schedule = buildSchedule({ runId: "test" });
    expect(schedule).toHaveLength(TOTAL_EPISODES);
    expect(TOTAL_EPISODES).toBe(216);
    expect([...new Set(schedule.map((entry) => entry.wave))]).toHaveLength(9);
    for (const repetition of [1, 2, 3]) {
      const order = [
        ...new Set(
          schedule
            .filter((entry) => entry.repetition === repetition)
            .sort((a, b) => a.conditionPosition - b.conditionPosition)
            .map((entry) => entry.condition),
        ),
      ];
      expect(order).toEqual(latinSquareConditionOrder(repetition));
    }
    for (const wave of new Set(schedule.map((entry) => entry.wave))) {
      for (const batch of new Set(
        schedule.filter((entry) => entry.wave === wave).map((entry) => entry.batch),
      )) {
        const batchEntries = schedule.filter(
          (entry) => entry.wave === wave && entry.batch === batch,
        );
        expect(batchEntries.length).toBeLessThanOrEqual(MAX_CONCURRENCY);
        expect(new Set(batchEntries.map((entry) => entry.workerId)).size).toBe(batchEntries.length);
      }
      const modeOrder = [
        ...new Set(schedule.filter((entry) => entry.wave === wave).map((entry) => entry.mode)),
      ];
      expect(modeOrder).toEqual(MODES);
    }
  });

  test("separates worker identities within every family episode", () => {
    const schedule = buildSchedule();
    for (const familyEpisode of new Set(schedule.map((entry) => entry.familyEpisode))) {
      const rows = schedule.filter((entry) => entry.familyEpisode === familyEpisode);
      expect(rows).toHaveLength(MODES.length);
      expect(new Set(rows.map((entry) => entry.workerId)).size).toBe(MODES.length);
    }
    expect(new Set(schedule.map((entry) => entry.family)).size).toBe(FAMILIES.length);
    expect(new Set(schedule.map((entry) => entry.condition)).size).toBe(CONDITIONS.length);
  });

  test("keeps family and episode as verifier-visible workspace parents", () => {
    const entry = buildSchedule({ runId: "verifier-layout" })[0]!;
    const workspace = attemptWorkspaceForEntry(entry, 2);
    expect(workspace.endsWith(`/attempt-2/${entry.family}/${entry.mode}/workspace`)).toBe(true);
  });

  test("retries only model 429/5xx failures, up to three total attempts", async () => {
    let calls = 0;
    const result = await runWithRetries(
      async () => {
        calls += 1;
        if (calls < 3)
          throw Object.assign(new Error("model HTTP 429"), { kind: "model", status: 429 });
        return "ok";
      },
      { sleep: async () => undefined },
    );
    expect(result).toEqual({ value: "ok", attempts: 3 });
    expect(calls).toBe(3);
    calls = 0;
    await expect(
      runWithRetries(
        async () => {
          calls += 1;
          throw Object.assign(new Error("model HTTP 429"), { kind: "model", status: 429 });
        },
        { maxAttempts: 10, sleep: async () => undefined },
      ),
    ).rejects.toThrow("model HTTP 429");
    expect(calls).toBe(3);
    expect(
      isRetryableModelFailure(
        Object.assign(new Error("model 503"), { kind: "model", status: 503 }),
      ),
    ).toBe(true);
    expect(
      isRetryableModelFailure(
        Object.assign(new Error("verifier 503"), { kind: "verifier", status: 503 }),
      ),
    ).toBe(false);
    expect(
      isRetryableModelFailure(
        Object.assign(new Error("runner 503"), { kind: "runner", status: 503 }),
      ),
    ).toBe(false);
    expect(
      isRetryableModelFailure(
        Object.assign(new Error("model 400"), { kind: "model", status: 400 }),
      ),
    ).toBe(false);
    expect(
      isRetryableModelFailure(
        Object.assign(new Error("model step_finish tokens total 500 cache read 512"), {
          kind: "model",
        }),
      ),
    ).toBe(false);
    expect(
      isRetryableModelFailure(Object.assign(new Error("model HTTP 503"), { kind: "model" })),
    ).toBe(true);
    expect(
      isRetryableModelFailure(
        Object.assign(new Error('model provider response {"status":429}'), { kind: "model" }),
      ),
    ).toBe(true);
    expect(
      isRetryableModelFailure(
        Object.assign(new Error("model Unexpected server error. Check server logs for details."), {
          kind: "model",
        }),
      ),
    ).toBe(true);
  });

  test("uses exponential backoff with bounded injectable jitter", () => {
    expect(retryDelayMs(1, { baseDelayMs: 100, jitterRatio: 0, random: () => 0 })).toBe(100);
    expect(retryDelayMs(2, { baseDelayMs: 100, jitterRatio: 0, random: () => 1 })).toBe(200);
    expect(retryDelayMs(3, { baseDelayMs: 100, jitterRatio: 0.5, random: () => 0 })).toBe(400);
    const delay = retryDelayMs(3, { baseDelayMs: 100, jitterRatio: 0.5, random: () => 1 });
    expect(delay).toBeGreaterThanOrEqual(400);
    expect(delay).toBeLessThanOrEqual(600);
  });

  test("probes OpenRouter once through the benchmark reverse route", async () => {
    const root = mkdtempSync(join(tmpdir(), "clanker-team-proof-provider-probe-"));
    const calls: Array<{ args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
    const previousOpenRouterKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "test-openrouter-preflight-key";
    try {
      const selected = await probeInitialProvider(
        "/tmp/team-proof-compose.yml",
        root,
        async (_command, args, options) => {
          calls.push({ args, env: options.env });
          return { exitCode: 0, stdout: "HTTP 200\n", stderr: "", elapsedMs: 1 };
        },
      );
      expect(selected).toBe(OPENROUTER_MODEL);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.args).toContain("--interactive=false");
      expect(JSON.stringify(calls[0]!.args)).toContain("/openrouter/chat/completions");
      expect(JSON.stringify(calls[0]!.args)).not.toContain("test-openrouter-preflight-key");
      expect(calls[0]!.env).not.toHaveProperty("CLANKER_API_KEY");
      expect(calls[0]!.env?.OPENROUTER_API_KEY).toBe("test-openrouter-preflight-key");
    } finally {
      if (previousOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = previousOpenRouterKey;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps OpenRouter across retryable failures", async () => {
    const root = mkdtempSync(join(tmpdir(), "clanker-team-proof-provider-"));
    const workers = Array.from({ length: MAX_CONCURRENCY }, (_, index) => ({
      workerId: `worker-${index + 1}`,
      apiKey: `clk_provider_${index}_long_test_key_value`,
    }));
    const credentials = {
      benchmarkId: "provider-test",
      workers,
      repetitions: Object.fromEntries([1, 2, 3].map((repetition) => [repetition, { workers }])),
    };
    const credentialsPath = join(root, "credentials.json");
    writeFileSync(credentialsPath, `${JSON.stringify(credentials)}\n`);
    const modelEvents = `${JSON.stringify({
      type: "step_finish",
      part: { reason: "stop", tokens: { total: 1 } },
    })}\n`;
    const models: string[] = [];
    let calls = 0;
    const command = async (_command: string, args: readonly string[]) => {
      models.push(args[args.indexOf("--model") + 1] ?? "");
      calls += 1;
      if (calls === 1) return { exitCode: 0, stdout: "model HTTP 429\n", stderr: "", elapsedMs: 1 };
      return { exitCode: 0, stdout: modelEvents, stderr: "", elapsedMs: 1 };
    };
    const verifierCommand = async () => ({
      exitCode: 0,
      stdout: "verifier passed\n",
      stderr: "",
      elapsedMs: 1,
    });
    const previousOpenRouterKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "test-openrouter-provider-key";
    try {
      await runTeamProof({
        mode: "live",
        runId: "provider-switch-test",
        outputRoot: root,
        credentialsPath,
        composeFile: "/tmp/team-proof-compose.yml",
        serverUrl: "http://team-api:8787",
        maxConcurrency: 1,
        providerProbe: async () => OPENROUTER_MODEL,
        command,
        verifierCommand,
      });
    } finally {
      if (previousOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = previousOpenRouterKey;
    }
    expect(models.slice(0, 3)).toEqual([OPENROUTER_MODEL, OPENROUTER_MODEL, OPENROUTER_MODEL]);
    expect(models).not.toContain(OPENCODE_MODEL);
    expect(models).not.toContain(HETZNER_MODEL);
    rmSync(root, { recursive: true, force: true });
  }, 60_000);

  test("resumes from atomic terminal checkpoints without rerunning episodes", async () => {
    const root = mkdtempSync(join(tmpdir(), "clanker-team-proof-resume-"));
    const workers = Array.from({ length: MAX_CONCURRENCY }, (_, index) => ({
      workerId: `worker-${index + 1}`,
      apiKey: `clk_resume_${index}_long_test_key_value`,
    }));
    const credentials = {
      benchmarkId: "resume-test",
      workers,
      repetitions: Object.fromEntries([1, 2, 3].map((repetition) => [repetition, { workers }])),
    };
    const credentialsPath = join(root, "credentials.json");
    writeFileSync(credentialsPath, `${JSON.stringify(credentials)}\n`);
    const modelEvents = `${JSON.stringify({
      type: "step_finish",
      part: { reason: "stop", tokens: { total: 1 } },
    })}\n`;
    const invokedEpisodes: string[] = [];
    let terminalEpisodes = 0;
    const command = async (
      _command: string,
      _args: readonly string[],
      options: { env?: NodeJS.ProcessEnv },
    ) => {
      const workspace = options.env?.TEAM_PROOF_WORKSPACE ?? "";
      const match = workspace.match(/\/workspaces\/([^/]+)\//);
      if (match) invokedEpisodes.push(match[1]!);
      return { exitCode: 0, stdout: modelEvents, stderr: "", elapsedMs: 1 };
    };
    const verifierCommand = async () => ({
      exitCode: 0,
      stdout: "verifier passed\n",
      stderr: "",
      elapsedMs: 1,
    });
    const previousOpenRouterKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "test-openrouter-provider-key";
    try {
      await expect(
        runTeamProof({
          mode: "live",
          runId: "resume-test",
          outputRoot: root,
          credentialsPath,
          composeFile: "/tmp/team-proof-compose.yml",
          serverUrl: "http://team-api:8787",
          maxConcurrency: 1,
          providerProbe: async () => OPENROUTER_MODEL,
          command,
          verifierCommand,
          onEpisodeTerminal: () => {
            terminalEpisodes += 1;
            if (terminalEpisodes === 5) throw new Error("simulated interruption");
          },
        }),
      ).rejects.toThrow("simulated interruption");

      const checkpointPath = checkpointPathForRun(root);
      expect(existsSync(checkpointPath)).toBe(true);
      const partial = readCheckpoint(checkpointPath);
      expect(Object.keys(partial.episodes)).toHaveLength(5);
      const firstEpisodeIds = Object.keys(partial.episodes);
      const firstFingerprint = partial.scheduleFingerprint;
      expect(partial.episodes[firstEpisodeIds[0]!]!.normalizedRun).toBeDefined();
      expect(partial.episodes[firstEpisodeIds[0]!]!.result.provider).toBeDefined();
      expect(readdirSync(root).some((name) => name.endsWith(".tmp"))).toBe(false);

      const resumed = await runTeamProof({
        mode: "live",
        runId: "resume-test",
        outputRoot: root,
        credentialsPath,
        composeFile: "/tmp/team-proof-compose.yml",
        serverUrl: "http://team-api:8787",
        maxConcurrency: 1,
        resume: true,
        providerProbe: async () => OPENROUTER_MODEL,
        command,
        verifierCommand,
      });
      expect(resumed.manifest.runCount).toBe(TOTAL_EPISODES);
      expect(JSON.parse(readFileSync(join(root, "runs.json"), "utf8"))).toHaveLength(
        TOTAL_EPISODES,
      );
      expect(readCheckpoint(checkpointPath).scheduleFingerprint).toBe(firstFingerprint);
      expect(Object.keys(readCheckpoint(checkpointPath).episodes)).toHaveLength(TOTAL_EPISODES);
      expect(invokedEpisodes).toHaveLength(TOTAL_EPISODES);
      for (const episodeId of firstEpisodeIds)
        expect(invokedEpisodes.filter((value) => value === episodeId)).toHaveLength(1);

      delete process.env.OPENROUTER_API_KEY;
      let completedResumeProbeCalls = 0;
      await runTeamProof({
        mode: "live",
        runId: "resume-test",
        outputRoot: root,
        credentialsPath,
        composeFile: "/tmp/team-proof-compose.yml",
        serverUrl: "http://team-api:8787",
        maxConcurrency: 1,
        resume: true,
        providerProbe: async () => {
          completedResumeProbeCalls += 1;
          throw new Error("completed resume must not probe the provider");
        },
        command,
        verifierCommand,
      });
      expect(completedResumeProbeCalls).toBe(0);
      expect(invokedEpisodes).toHaveLength(TOTAL_EPISODES);
    } finally {
      if (previousOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = previousOpenRouterKey;
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("requires a matching fingerprint for --resume and records resolved limits", async () => {
    expect(
      parseOptions(["--planning", "--max-concurrency", "2", "--timeout-ms", "1234"]),
    ).toMatchObject({
      mode: "planning",
      maxConcurrency: 2,
      timeoutMs: 1234,
    });
    expect(() => parseOptions(["--planning", "--max-concurrency", "2.5"])).toThrow(
      "positive integer",
    );
    expect(() => parseOptions(["--planning", "--unknown"])).toThrow("unknown or malformed");
    expect(() => parseOptions(["--planning", "--max-concurrency"])).toThrow("requires a value");
    expect(() => parseOptions(["--resume", "--planning"])).toThrow("requires live mode");
    expect(parseOptions(["--planning", "--harness", "pi"])).toMatchObject({ harness: "pi" });
    expect(() => parseOptions(["--planning", "--harness", "codex"])).toThrow(
      "--harness must be opencode or pi",
    );

    const root = mkdtempSync(join(tmpdir(), "clanker-team-proof-fingerprint-"));
    try {
      const planned = await runTeamProof({
        mode: "planning",
        runId: "fingerprint-test",
        outputRoot: root,
        maxConcurrency: 2,
        timeoutMs: 1234,
      });
      expect(planned.manifest.maxConcurrency).toBe(2);
      expect(planned.manifest.timeoutMs).toBe(1234);
      const manifestPath = join(root, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      manifest.scheduleFingerprint = "mismatch";
      writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`);
      const workers = Array.from({ length: MAX_CONCURRENCY }, (_, index) => ({
        workerId: `worker-${index + 1}`,
        apiKey: `clk_fingerprint_${index}_long_test_key_value`,
      }));
      const credentialsPath = join(root, "credentials.json");
      writeFileSync(
        credentialsPath,
        `${JSON.stringify({ workers, repetitions: Object.fromEntries([1, 2, 3].map((repetition) => [repetition, { workers }])) })}\n`,
      );
      const previousOpenRouterKey = process.env.OPENROUTER_API_KEY;
      process.env.OPENROUTER_API_KEY = "test-openrouter-provider-key";
      try {
        await expect(
          runTeamProof({
            mode: "live",
            runId: "fingerprint-test",
            outputRoot: root,
            credentialsPath,
            resume: true,
            serverUrl: "http://team-api:8787",
          }),
        ).rejects.toThrow("fingerprint does not match");
      } finally {
        if (previousOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
        else process.env.OPENROUTER_API_KEY = previousOpenRouterKey;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("redacts keys and planning mode performs no Docker/model calls", async () => {
    const secret = "clk_bench_test_secret_123456789";
    expect(redactSecrets(`Authorization: Bearer ${secret}; key=${secret}`, [secret])).not.toContain(
      secret,
    );
    const result = await runTeamProof({
      mode: "planning",
      runId: "planning-test",
      outputRoot: "/tmp/team-proof-planning-test",
    });
    expect(result.executed).toBe(false);
    expect(result.manifest.scheduleCount).toBe(216);
  });

  test("injects only the selected worker key into the Docker command", () => {
    const entry = buildSchedule({ runId: "credentials" }).find(
      (candidate) => candidate.condition === "shared_memory",
    )!;
    const secret = "clk_bench_selected_secret_123456789";
    const previousOpenRouterKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "openrouter_runtime_secret_for_worker";
    const invocation = dockerCommandForEpisode(
      entry,
      { apiKey: secret },
      "/tmp/compose.yml",
      "/tmp/workspace",
      "solve",
      "/tmp/state",
      "http://team-api:8787",
    );
    expect(invocation.args).not.toContain(secret);
    expect(invocation.env.CLANKER_API_KEY).toBe(secret);
    expect(invocation.env.OPENROUTER_API_KEY).toBe("openrouter_runtime_secret_for_worker");
    expect(invocation.env.CLANKER_SERVER_URL).toBe("http://team-api:8787");
    expect(invocation.env.TEAM_PROOF_UID).toBeDefined();
    expect(invocation.env.TEAM_PROOF_GID).toBeDefined();
    expect(invocation.args.some((arg) => arg.startsWith("TEAM_PROOF_UID="))).toBe(true);
    expect(invocation.args.some((arg) => arg.startsWith("TEAM_PROOF_GID="))).toBe(true);
    expect(invocation.args).toContain(OPENROUTER_MODEL);
    expect(invocation.args).toContain("--name");
    expect(invocation.args).toContain(invocation.containerName);
    expect(JSON.stringify(invocation.args)).not.toContain("credentials.json");
    const noMemory = dockerCommandForEpisode(
      { ...entry, condition: "no_memory" },
      { apiKey: secret },
      "/tmp/compose.yml",
      "/tmp/workspace",
    );
    expect(noMemory.args).toContain("--interactive=false");
    expect(noMemory.args).toContain("--title");
    expect(noMemory.args).toContain(`team-proof-${entry.id}-attempt-1`);
    const variantIndex = noMemory.args.indexOf("--variant");
    expect(noMemory.args.slice(variantIndex, variantIndex + 2)).toEqual([
      "--variant",
      OPENROUTER_VARIANT,
    ]);
    expect(OPENROUTER_VARIANT).toBe("max");
    expect(noMemory.env.CLANKER_API_KEY).toBeUndefined();
    const isolated = dockerCommandForEpisode(
      { ...entry, condition: "isolated_memory" },
      { apiKey: secret },
      "/tmp/compose.yml",
      "/tmp/workspace",
    );
    expect(isolated.env.CLANKER_MODE).toBe("local");
    expect(isolated.env.CLANKER_LOCAL_DB).toBe("/tmp/worker-state/clankeroverflow.sqlite");
    expect(isolated.env.CLANKER_LOCAL_SEMANTIC).toBeUndefined();
    const unsupported = dockerCommandForEpisode(
      entry,
      { apiKey: secret },
      "/tmp/compose.yml",
      "/tmp/workspace",
      "solve",
      "/tmp/state",
      "http://team-api:8787",
      2,
      HETZNER_MODEL,
    );
    expect(unsupported.args).toContain(OPENROUTER_MODEL);
    expect(unsupported.args).not.toContain(HETZNER_MODEL);
    if (previousOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = previousOpenRouterKey;
  });

  test("emits Pi JSON-mode args and the Pi worker dockerfile", () => {
    const entry = buildSchedule({ runId: "pi-harness" }).find(
      (candidate) => candidate.condition === "no_memory",
    )!;
    const invocation = dockerCommandForEpisode(
      entry,
      { apiKey: "clk_pi_harness_long_test_key_value" },
      "/tmp/compose.yml",
      "/tmp/workspace",
      "solve the fixture",
      "/tmp/state",
      undefined,
      1,
      OPENROUTER_MODEL,
      "pi",
    );
    expect(invocation.args).toContain("--mode");
    expect(invocation.args).toContain("json");
    expect(invocation.args).toContain("--thinking");
    expect(invocation.args).toContain("max");
    expect(invocation.args).toContain("--exclude-tools");
    expect(invocation.args).toContain("ask_question");
    expect(invocation.args).not.toContain("--variant");
    expect(invocation.args).not.toContain("--format");
    expect(invocation.env.TEAM_PROOF_WORKER_DOCKERFILE).toContain("Dockerfile.worker.pi");
  });

  test("uses xhigh for the second OpenRouter model", () => {
    const entry = buildSchedule({ runId: "luna-reasoning" }).find(
      (candidate) => candidate.condition === "no_memory",
    )!;
    const invocation = dockerCommandForEpisode(
      entry,
      { apiKey: "clk_luna_harness_long_test_key_value" },
      "/tmp/compose.yml",
      "/tmp/workspace",
      "solve the fixture",
      "/tmp/state",
      undefined,
      1,
      SECOND_OPENROUTER_MODEL,
    );
    expect(invocation.args).toContain(SECOND_OPENROUTER_MODEL);
    const variantIndex = invocation.args.indexOf("--variant");
    expect(invocation.args.slice(variantIndex, variantIndex + 2)).toEqual([
      "--variant",
      SECOND_OPENROUTER_VARIANT,
    ]);
  });

  test("defers shared seed persist until the seed wave finishes", () => {
    const sharedSeed = buildSchedule({ runId: "seed-barrier" }).find(
      (entry) => entry.condition === "shared_memory" && entry.mode === "seed",
    )!;
    const isolatedSeed = buildSchedule({ runId: "seed-barrier" }).find(
      (entry) => entry.condition === "isolated_memory" && entry.mode === "seed",
    )!;
    const sharedSafe = buildSchedule({ runId: "seed-barrier" }).find(
      (entry) => entry.condition === "shared_memory" && entry.mode === "safe_recurrence",
    )!;
    expect(shouldDeferSharedSeedPersist(sharedSeed)).toBe(true);
    expect(shouldDeferSharedSeedPersist(isolatedSeed)).toBe(false);
    expect(shouldDeferSharedSeedPersist(sharedSafe)).toBe(false);
  });

  test("runs memory persistence in a separate post-verifier container", () => {
    const entry = buildSchedule({ runId: "capture" }).find(
      (candidate) => candidate.condition === "shared_memory",
    )!;
    const invocation = dockerCommandForMemoryAction(
      entry,
      { apiKey: "clk_capture_long_test_key_value" },
      "/tmp/compose.yml",
      "/tmp/workspace",
      "/tmp/state",
      "http://team-api:8787",
      1,
      ["record-use", "--solution-id", "solution-1"],
    );
    const entrypointIndex = invocation.args.indexOf("--entrypoint");
    expect(invocation.containerName).toContain("-capture-a1");
    expect(invocation.args.slice(entrypointIndex, entrypointIndex + 4)).toEqual([
      "--entrypoint",
      "clanker",
      "worker",
      "record-use",
    ]);
  });

  test("accepts sanitized candidates and rejects canaries or local paths", () => {
    const root = mkdtempSync(join(tmpdir(), "clanker-team-proof-candidate-"));
    const path = join(root, "candidate.json");
    try {
      writeFileSync(
        path,
        JSON.stringify({
          schemaVersion: 1,
          episodeId: "episode-1",
          decision: "learn",
          problem: "A reusable runtime failure",
          rootCause: "A fixed resource is reused",
          solution: "Allocate the resource dynamically",
          verification: "node test.mjs passed",
          tags: "node,runtime",
          fingerprints: "resource collision",
        }),
      );
      expect(readMemoryCandidate(path, "episode-1")).toMatchObject({ decision: "learn" });

      writeFileSync(
        path,
        JSON.stringify({
          schemaVersion: 1,
          episodeId: "episode-1",
          decision: "dismiss",
          reason: "contains TEAM_PROOF_CANARY_FOR_TEST",
        }),
      );
      expect(() => readMemoryCandidate(path, "episode-1")).toThrow("secret or local path");

      writeFileSync(
        path,
        JSON.stringify({
          schemaVersion: 1,
          episodeId: "episode-1",
          decision: "learn",
          problem: "Failure in /workspace/private/file",
          rootCause: "Local path",
          solution: "Fix it",
          verification: "passed",
          tags: "test",
          fingerprints: "test",
        }),
      );
      expect(() => readMemoryCandidate(path, "episode-1")).toThrow("secret or local path");

      writeFileSync(
        path,
        JSON.stringify({
          schemaVersion: 1,
          episodeId: "episode-1",
          decision: "dismiss",
          reason: "Do not retain https://internal.example.test or owner@example.test",
        }),
      );
      expect(() => readMemoryCandidate(path, "episode-1")).toThrow("secret or local path");

      writeFileSync(
        path,
        JSON.stringify({
          schemaVersion: 1,
          episodeId: "episode-1",
          decision: "reuse",
          solutionId: "25c745ee-...-d9b6fe9fdade",
          appliedSummary: "Applied the matched fix",
          verification: "node test.mjs passed",
        }),
      );
      expect(() => readMemoryCandidate(path, "episode-1")).toThrow("full solution UUID");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("force-removes the exact named worker after a timeout", async () => {
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    await removeTimedOutContainer("team-proof-r1-c1-case-seed-a1", async (command, args) => {
      calls.push({ command, args });
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    expect(calls).toEqual([
      {
        command: "docker",
        args: ["rm", "-f", "team-proof-r1-c1-case-seed-a1"],
      },
    ]);
  });

  test("records every terminal episode and writes analysis-backed reports", async () => {
    const root = mkdtempSync(join(tmpdir(), "clanker-team-proof-run-"));
    const workers = Array.from({ length: MAX_CONCURRENCY }, (_, index) => ({
      workerId: `worker-${index + 1}`,
      apiKey: `clk_bench_base_${index}_long_test_key_value`,
    }));
    const credentials = {
      benchmarkId: "test-benchmark",
      workers,
      repetitions: Object.fromEntries(
        [1, 2, 3].map((repetition) => [
          repetition,
          {
            workers: workers.map((worker, index) => ({
              ...worker,
              apiKey: `clk_bench_r${repetition}_${index}_long_test_key_value`,
            })),
          },
        ]),
      ),
    };
    const credentialsPath = join(root, "credentials.json");
    writeFileSync(credentialsPath, `${JSON.stringify(credentials)}\n`);
    const modelEvents = `${JSON.stringify({
      type: "step_finish",
      part: { reason: "stop", tokens: { total: 1 } },
    })}\n`;
    let commandCalls = 0;
    const command = async () => {
      commandCalls += 1;
      if (commandCalls === 1)
        return { exitCode: 124, stdout: "", stderr: "", elapsedMs: 1, timedOut: true };
      return {
        exitCode: 0,
        stdout: modelEvents,
        stderr: "",
        elapsedMs: 1,
      };
    };
    const cleanupCommand = async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "cleanup failed",
      elapsedMs: 1,
    });
    const verifierCommand = async () => ({
      exitCode: 0,
      stdout: "verifier passed\n",
      stderr: "",
      elapsedMs: 1,
    });

    const previousOpenRouterKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "test-openrouter-provider-key";
    const result = await runTeamProof({
      mode: "live",
      runId: "terminal-records-test",
      outputRoot: root,
      credentialsPath,
      composeFile: "/tmp/team-proof-compose.yml",
      serverUrl: "http://team-api:8787",
      providerProbe: async () => OPENROUTER_MODEL,
      command,
      cleanupCommand,
      verifierCommand,
    }).finally(() => {
      if (previousOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = previousOpenRouterKey;
    });

    const runs = JSON.parse(readFileSync(join(root, "runs.json"), "utf8")) as Array<{
      status?: string;
    }>;
    const reportInput = JSON.parse(readFileSync(join(root, "report-inputs.json"), "utf8")) as {
      scenarios: Array<Record<string, unknown>>;
    };
    const summary = JSON.parse(readFileSync(join(root, "summary.json"), "utf8")) as {
      summary: { runCount: number };
    };
    expect(result.manifest.runCount).toBe(TOTAL_EPISODES);
    expect(runs).toHaveLength(TOTAL_EPISODES);
    expect(runs.filter((run) => run.status === "timeout")).toHaveLength(1);
    expect(summary.summary.runCount).toBe(TOTAL_EPISODES);
    expect(reportInput.scenarios).toHaveLength(24);
    expect(
      reportInput.scenarios.some((scenario) => scenario.expectedMemoryAction === "dismiss"),
    ).toBe(true);
    expect(readFileSync(join(root, "report.md"), "utf8")).toContain("# OpenCode Team Memory Proof");
  }, 60_000);
});
