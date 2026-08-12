import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  aggregateStepFinishUsage,
  analyzeTeamProof,
  normalizeOpenCodeEvents,
  parseOpenCodeNdjson,
  renderTeamProofMarkdown,
  type EpisodeKind,
  type OpenCodeEvent,
  type TeamCondition,
  type TeamProofInput,
  type TeamRunRecord,
  type TeamScenario,
} from "./opencode-team-proof";

export type OpenCodeRecordOptions = {
  workspaceDir: string;
  outputPath: string;
  reportInputPath?: string;
  reportPath?: string;
  summaryPath?: string;
  eventsPath?: string;
  scenarioId?: string;
  familyId?: string;
  episode?: EpisodeKind;
  condition?: TeamCondition;
  benchmarkId?: string;
  workerId?: string;
  installationId?: string | null;
  repetition?: number;
  attempt?: number;
  prompt?: string;
  model?: string;
  agent?: string;
  timeoutMs: number;
  keepTemp: boolean;
};

export type OpenCodeRunMetadata = {
  benchmarkId?: string;
  scenarioId: string;
  familyId?: string;
  episode: EpisodeKind;
  condition: TeamCondition;
  workerId?: string;
  installationId?: string | null;
  repetition?: number;
  attempt?: number;
  verifier?: { passed: boolean; evidence: string };
  changedFiles?: string[];
  secretCanaries?: string[];
  captureEligible?: boolean;
  searchRequired?: boolean;
  upstreamSeedFailed?: boolean;
  solutionDelta?: TeamRunRecord["solutionDelta"];
  evidenceDelta?: TeamRunRecord["evidenceDelta"];
};

export function opencodeCommand() {
  return process.env.OPENCODE_BIN || "opencode";
}

export function opencodeArgs(
  options: Pick<OpenCodeRecordOptions, "workspaceDir" | "model" | "agent">,
  prompt: string,
) {
  const args = ["run", "--format", "json"];
  if (options.model) args.push("--model", options.model);
  args.push("--dir", options.workspaceDir);
  if (options.agent) args.push("--agent", options.agent);
  args.push(prompt);
  return args;
}

export const openCodeArgs = opencodeArgs;
export const openCodeCommand = opencodeCommand;

/** Parse a saved OpenCode NDJSON file without invoking OpenCode. */
export function parseOpenCodeEventsFile(eventsPath: string) {
  return parseOpenCodeNdjson(readFileSync(eventsPath, "utf8"));
}

export const parseOpenCodeEvents = parseOpenCodeEventsFile;

export function parseOpenCodeUsage(eventsPath: string, elapsedMs?: number) {
  return aggregateStepFinishUsage(parseOpenCodeEventsFile(eventsPath), elapsedMs);
}

export function parseOpenCodeTrace(eventsPath: string, elapsedMs?: number) {
  const events = parseOpenCodeEventsFile(eventsPath);
  const trace = normalizeOpenCodeEvents(events);
  return {
    ...trace,
    usage: elapsedMs === undefined ? trace.usage : { ...trace.usage, elapsedMs },
  };
}

function baseMetadata(
  metadata: OpenCodeRunMetadata,
): Required<
  Pick<
    OpenCodeRunMetadata,
    "benchmarkId" | "familyId" | "workerId" | "installationId" | "repetition" | "attempt"
  >
> {
  return {
    benchmarkId: metadata.benchmarkId ?? "opencode-team-proof",
    familyId: metadata.familyId ?? metadata.scenarioId,
    workerId: metadata.workerId ?? "worker-1",
    installationId: metadata.installationId ?? null,
    repetition: metadata.repetition ?? 1,
    attempt: metadata.attempt ?? 1,
  };
}

function textValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textValue).filter(Boolean).join("\n");
  if (!value || typeof value !== "object") return "";
  return Object.values(value as Record<string, unknown>)
    .map(textValue)
    .filter(Boolean)
    .join("\n");
}

function resultIds(value: unknown) {
  const text = textValue(value);
  const ids = [
    ...[...text.matchAll(/(?:^|\s)ID:\s*([A-Za-z0-9_-]+)/gm)].map((match) => match[1]!),
    ...[...text.matchAll(/\/solution\/([A-Za-z0-9_-]+)/g)].map((match) => match[1]!),
    ...[
      ...text.matchAll(
        /(?:matched and was reused|queued for remote publication|learned (?:locally|remotely)):\s*([A-Za-z0-9_-]+)/gi,
      ),
    ].map((match) => match[1]!),
  ];
  return [...new Set(ids)];
}

function inferredEvidenceDelta(
  toolCalls: TeamRunRecord["toolCalls"],
  verifierPassed: boolean,
): TeamRunRecord["evidenceDelta"] {
  const evidence: TeamRunRecord["evidenceDelta"] = [];
  for (const call of toolCalls) {
    const name = call.name.toLowerCase();
    const input =
      call.input && typeof call.input === "object" && !Array.isArray(call.input)
        ? (call.input as Record<string, unknown>)
        : {};
    const solutionId =
      typeof input.solution_id === "string"
        ? input.solution_id
        : typeof input.solutionId === "string"
          ? input.solutionId
          : undefined;
    const outcome = typeof input.outcome === "string" ? input.outcome.toLowerCase() : "";
    if (name.includes("record_solution_use") && outcome === "decisive" && solutionId) {
      evidence.push({ action: "use", solutionId, verifierPassed });
    }
    if (name.includes("report_solution_conflict")) {
      evidence.push({
        action: "conflict",
        solutionId,
        verifierPassed,
      });
    }
  }
  return evidence;
}

function inferredSolutionDelta(
  toolCalls: TeamRunRecord["toolCalls"],
  verifierPassed: boolean,
): TeamRunRecord["solutionDelta"] {
  return toolCalls
    .filter((call) => /learn_solution|learn-solution/i.test(call.name))
    .map((call) => {
      const output = `${textValue(call.output)}\n${textValue(call.metadata)}`;
      const duplicate =
        /Existing\s+\w+\s+solution matched|["']?status["']?\s*[:=]\s*["']duplicate/i.test(output);
      return {
        action: duplicate ? ("duplicate" as const) : ("learn" as const),
        solutionId: resultIds(call.output)[0] ?? resultIds(call.metadata)[0],
        duplicate,
        verifierPassed,
        timestamp: call.endedAt,
      };
    });
}

/** Convert a frozen event stream into the normalized run contract used by grading. */
export function recordOpenCodeEvents(
  source: string | OpenCodeEvent[],
  metadata: OpenCodeRunMetadata,
  elapsedMs = 0,
): TeamRunRecord {
  const events = typeof source === "string" ? parseOpenCodeNdjson(source) : source;
  const trace = normalizeOpenCodeEvents(events);
  const base = baseMetadata(metadata);
  return {
    benchmarkId: base.benchmarkId,
    repetition: base.repetition,
    condition: metadata.condition,
    scenarioId: metadata.scenarioId,
    familyId: base.familyId,
    episode: metadata.episode,
    workerId: base.workerId,
    installationId: base.installationId,
    sessionId: trace.sessionId,
    attempt: base.attempt,
    status: trace.completed
      ? "completed"
      : trace.errors.length > 0
        ? "model_error"
        : "runner_error",
    usage: { ...trace.usage, elapsedMs },
    toolCalls: trace.toolCalls,
    text: trace.text,
    finalAnswer: trace.finalAnswer,
    errors: trace.errors,
    verifier: metadata.verifier ?? { passed: false, evidence: "not run" },
    changedFiles: metadata.changedFiles ?? [],
    solutionDelta:
      metadata.solutionDelta ??
      inferredSolutionDelta(trace.toolCalls, metadata.verifier?.passed ?? false),
    evidenceDelta:
      metadata.evidenceDelta ??
      inferredEvidenceDelta(trace.toolCalls, metadata.verifier?.passed ?? false),
    captureEligible: metadata.captureEligible,
    searchRequired: metadata.searchRequired,
    secretCanaries: metadata.secretCanaries,
    upstreamSeedFailed: metadata.upstreamSeedFailed,
  };
}

export const normalizeOpenCodeRun = recordOpenCodeEvents;

/** Read frozen normalized runs and write redacted JSON and Markdown reports. */
export function writeTeamProofReport(inputPath: string, reportPath: string, summaryPath: string) {
  const input = JSON.parse(readFileSync(inputPath, "utf8")) as TeamProofInput | TeamRunRecord[];
  const analysis = analyzeTeamProof(input);
  mkdirSync(dirname(reportPath), { recursive: true });
  mkdirSync(dirname(summaryPath), { recursive: true });
  writeFileSync(reportPath, renderTeamProofMarkdown(analysis), "utf8");
  writeFileSync(summaryPath, `${JSON.stringify(analysis, null, 2)}\n`, "utf8");
  return analysis;
}

function runStatus(result: ReturnType<typeof spawnSync>, traceCompleted: boolean) {
  if (result.error && (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT")
    return "timeout" as const;
  if (result.status === 0 && traceCompleted) return "completed" as const;
  if (result.status === null || result.error) return "runner_error" as const;
  return "model_error" as const;
}

/** Execute one worker run. Tests should use recordOpenCodeEvents for deterministic grading. */
export function runOpenCodeOnce(
  options: OpenCodeRecordOptions,
  metadata: OpenCodeRunMetadata,
): TeamRunRecord {
  if (!options.prompt?.trim()) throw new Error("OpenCode prompt must not be empty");
  const createdWorkspace = !options.workspaceDir;
  const workspacePath =
    options.workspaceDir || mkdtempSync(joinTemp("clanker-opencode-workspace-"));
  const environmentRoot = mkdtempSync(join(tmpdir(), "clanker-opencode-env-"));
  const environment = isolatedEnvironment(environmentRoot);
  mkdirSync(workspacePath, { recursive: true });
  const eventsPath = options.eventsPath ?? `${options.outputPath}.ndjson`;
  mkdirSync(dirname(eventsPath), { recursive: true });
  const startedAt = Date.now();
  const result = spawnSync(opencodeCommand(), opencodeArgs(options, options.prompt), {
    cwd: workspacePath,
    env: { ...environment, CLANKER_BENCHMARK_CONDITION: metadata.condition },
    encoding: "utf8",
    timeout: options.timeoutMs,
    maxBuffer: 96 * 1024 * 1024,
  });
  const elapsedMs = Date.now() - startedAt;
  writeFileSync(eventsPath, result.stdout ?? "", "utf8");
  const run = recordOpenCodeEvents(readFileSync(eventsPath, "utf8"), metadata, elapsedMs);
  run.status = runStatus(result, run.status === "completed");
  if (run.status !== "completed") {
    run.errors = [
      ...new Set([
        ...(run.errors ?? []),
        result.stderr ?? result.error?.message ?? "OpenCode run failed",
      ]),
    ];
  }
  mkdirSync(dirname(options.outputPath), { recursive: true });
  writeFileSync(
    options.outputPath,
    `${JSON.stringify({ ...run, transcript: eventsPath }, null, 2)}\n`,
    "utf8",
  );
  if (!options.keepTemp) {
    if (createdWorkspace) rmSync(workspacePath, { recursive: true, force: true });
    rmSync(environmentRoot, { recursive: true, force: true });
  }
  return run;
}

function isolatedEnvironment(root: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "TMPDIR", "LANG", "LC_ALL", "TERM", "NO_COLOR", "FORCE_COLOR"]) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
  environment.HOME = join(root, "home");
  environment.XDG_CONFIG_HOME = join(root, "config");
  environment.XDG_DATA_HOME = join(root, "data");
  environment.XDG_STATE_HOME = join(root, "state");
  for (const path of [
    environment.HOME,
    environment.XDG_CONFIG_HOME,
    environment.XDG_DATA_HOME,
    environment.XDG_STATE_HOME,
  ]) {
    if (path) mkdirSync(path, { recursive: true });
  }
  return environment;
}

function joinTemp(prefix: string) {
  return `${tmpdir()}/${prefix}`;
}

function parseArgs(argv: string[]): OpenCodeRecordOptions {
  const options: OpenCodeRecordOptions = {
    workspaceDir: resolve(process.cwd()),
    outputPath: resolve(process.cwd(), "opencode-team-run.json"),
    scenarioId: undefined,
    timeoutMs: 600_000,
    keepTemp: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (!value) throw new Error(`Missing value for ${arg}`);
      index += 1;
      return value;
    };
    switch (arg) {
      case "--workspace":
        options.workspaceDir = resolve(next());
        break;
      case "--output":
        options.outputPath = resolve(next());
        break;
      case "--report-input":
        options.reportInputPath = resolve(next());
        break;
      case "--report":
        options.reportPath = resolve(next());
        break;
      case "--summary":
        options.summaryPath = resolve(next());
        break;
      case "--events":
        options.eventsPath = resolve(next());
        break;
      case "--prompt":
        options.prompt = next();
        break;
      case "--scenario":
        options.scenarioId = next();
        break;
      case "--family":
        options.familyId = next();
        break;
      case "--episode":
        options.episode = next() as EpisodeKind;
        break;
      case "--condition":
        options.condition = next() as TeamCondition;
        break;
      case "--benchmark":
        options.benchmarkId = next();
        break;
      case "--worker":
        options.workerId = next();
        break;
      case "--installation":
        options.installationId = next();
        break;
      case "--repetition":
        options.repetition = Number(next());
        break;
      case "--attempt":
        options.attempt = Number(next());
        break;
      case "--model":
        options.model = next();
        break;
      case "--agent":
        options.agent = next();
        break;
      case "--timeout-ms":
        options.timeoutMs = Number(next());
        break;
      case "--keep-temp":
        options.keepTemp = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.reportInputPath) {
    const reportPath = options.reportPath ?? resolve(dirname(options.reportInputPath), "report.md");
    const summaryPath =
      options.summaryPath ?? resolve(dirname(options.reportInputPath), "summary.json");
    writeTeamProofReport(options.reportInputPath, reportPath, summaryPath);
    process.stdout.write(`Wrote ${reportPath}\nWrote ${summaryPath}\n`);
    return;
  }
  const metadata: OpenCodeRunMetadata = {
    benchmarkId: options.benchmarkId,
    scenarioId: options.scenarioId ?? "manual",
    familyId: options.familyId,
    episode: options.episode ?? "seed",
    condition: options.condition ?? "no_memory",
    workerId: options.workerId,
    installationId: options.installationId,
    repetition: options.repetition,
    attempt: options.attempt,
  };
  const run = runOpenCodeOnce(options, metadata);
  process.stdout.write(`${JSON.stringify(run, null, 2)}\n`);
}

const entrypoint = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entrypoint) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

export type { TeamScenario };
