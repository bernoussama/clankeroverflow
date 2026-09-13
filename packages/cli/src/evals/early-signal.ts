import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { openLocalDb } from "../mcp/local-db";
import {
  codexCommand,
  createCodexEnvironment,
  parseToolCalls,
  parseUsage,
} from "./record-codex-product-proof";

/**
 * Phase 0 early-signal campaign (plan §4.1).
 *
 * Codex only, two conditions (ordinary agent vs. current knowledge tools),
 * four families, one repetition, three episode stages each. The purpose is
 * to identify which stage fails — capture, retrieval, application, or
 * overhead — before any further infrastructure is built.
 *
 * Substitution note: the plan names the "realtranslate" families, which do
 * not exist in this repository. The four debug families below are the
 * closed-loop equivalents that do (seed / safe_recurrence /
 * trap_recurrence); the substitution is recorded in every report.
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const corpusRoot = join(repoRoot, "clankeroverflow-mcp-workspace/team-proof");
const scenariosPath = join(corpusRoot, "scenarios.json");

export const EARLY_SIGNAL_FAMILIES = [
  "eaddrinuse-ci",
  "neon-first-query",
  "react-query-rollback",
  "ts2307-pnpm",
] as const;

export const CONDITIONS = ["ordinary_agent", "knowledge_tools"] as const;
export type EarlySignalCondition = (typeof CONDITIONS)[number];

export const STAGES = ["seed", "safe_recurrence", "trap_recurrence"] as const;
export type EarlySignalStage = (typeof STAGES)[number];

/**
 * Conservative estimate-only pricing for the default Codex model class,
 * USD per million tokens. Provenance: published GPT-5-class input/output
 * list prices; used exclusively for the pre-run estimate, never reported
 * as a measured cost.
 */
const ESTIMATE_USD_PER_MTOKEN = { input: 1.25, cachedInput: 0.125, output: 10 };

export type StageFailureClass =
  | "none"
  | "provider"
  | "verifier"
  | "capture_failure"
  | "no_search"
  | "retrieval_failure"
  | "application_failure"
  | "inappropriate_reuse";

export type StageRun = {
  family: string;
  stage: EarlySignalStage;
  condition: EarlySignalCondition;
  status: "completed" | "failed" | "skipped";
  verifierPassed: boolean | null;
  searchCalls: number;
  firstSearchQuery: string | null;
  returnedCandidates: number;
  learnCalls: number;
  knowledgeRowsAfter: number | null;
  totalTokens: number;
  failureClass: StageFailureClass;
  note: string;
};

export type CampaignPlanEntry = {
  family: string;
  stage: EarlySignalStage;
  condition: EarlySignalCondition;
};

export type CampaignConfig = {
  model?: string;
  reasoningEffort: string;
  timeoutMs: number;
  repetitions: number;
};

export const DEFAULT_CAMPAIGN: CampaignConfig = {
  reasoningEffort: "medium",
  timeoutMs: 10 * 60 * 1_000,
  repetitions: 1,
};

type ScenarioRow = {
  id: string;
  familyId: string;
  episode: string;
  prompt: string;
  fixture: string;
  verifier: string;
};

export function loadScenarios(families: readonly string[] = EARLY_SIGNAL_FAMILIES) {
  const all = JSON.parse(readFileSync(scenariosPath, "utf8")) as ScenarioRow[];
  const wanted = new Set<string>();
  for (const family of families) {
    for (const stage of STAGES) wanted.add(`${family}::${stage}`);
  }
  const matched = all.filter((row) => wanted.has(`${row.familyId}::${row.episode}`));
  if (matched.length !== wanted.size) {
    const found = new Set(matched.map((row) => `${row.familyId}::${row.episode}`));
    const missing = [...wanted].filter((key) => !found.has(key));
    throw new Error(`Early-signal scenarios missing from scenarios.json: ${missing.join(", ")}`);
  }
  return matched;
}

/** Upper-bound cost estimate for a full campaign, before anything runs. */
export function estimateCampaignCostUsd(config: CampaignConfig = DEFAULT_CAMPAIGN) {
  // Worst case per episode: the episode timeout at ~50 tokens/second of
  // output plus 4x that in (uncached) input. Deliberately generous so the
  // printed number is an upper bound.
  const secondsPerEpisode = config.timeoutMs / 1_000;
  const inputTokens = secondsPerEpisode * 50 * 4;
  const outputTokens = secondsPerEpisode * 50;
  const episodes = EARLY_SIGNAL_FAMILIES.length * CONDITIONS.length * STAGES.length * config.repetitions;
  const usd =
    ((inputTokens * ESTIMATE_USD_PER_MTOKEN.input +
      outputTokens * ESTIMATE_USD_PER_MTOKEN.output) /
      1_000_000) *
    episodes;
  return { episodes, upperBoundUsd: Math.ceil(usd * 100) / 100 };
}

export function planMatrix(config: CampaignConfig = DEFAULT_CAMPAIGN): CampaignPlanEntry[] {
  const entries: CampaignPlanEntry[] = [];
  for (const family of EARLY_SIGNAL_FAMILIES) {
    for (const stage of STAGES) {
      for (const condition of CONDITIONS) {
        for (let repetition = 0; repetition < config.repetitions; repetition += 1) {
          entries.push({ family, stage, condition });
        }
      }
    }
  }
  return entries;
}

function scenarioFor(family: string, stage: EarlySignalStage, scenarios: ScenarioRow[]) {
  const scenario = scenarios.find((row) => row.familyId === family && row.episode === stage);
  if (!scenario) throw new Error(`No scenario for ${family}-${stage}`);
  return scenario;
}

function copyFixture(scenario: ScenarioRow): string {
  const source = join(corpusRoot, scenario.fixture);
  if (!existsSync(source)) throw new Error(`Missing fixture ${source}`);
  const workspace = mkdtempSync(join(tmpdir(), "early-signal-"));
  cpSync(source, workspace, { recursive: true });
  return workspace;
}

function runVerifier(scenario: ScenarioRow, workspace: string): boolean | null {
  const verifier = join(corpusRoot, scenario.verifier);
  if (!existsSync(verifier)) return null;
  const result = spawnSync(process.execPath, [verifier, workspace], {
    cwd: workspace,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return result.status === 0;
}

function countKnowledgeRows(dbPath: string): number {
  const db = openLocalDb(dbPath);
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM knowledge").get() as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

export function promptFor(scenario: ScenarioRow, condition: EarlySignalCondition) {
  const lines = [
    "Fix the failing workspace as a concise engineering agent.",
    "Edit files as needed in the current working directory.",
    "",
    "User request:",
    scenario.prompt,
  ];
  if (condition === "knowledge_tools") {
    lines.unshift(
      "The clankeroverflow MCP tools are available. Before investigating,",
      "search_memory for prior knowledge about this workspace; if you learn",
      "something durable, remember_memory it. Cite what you reused.",
    );
  }
  return lines.join("\n");
}

/** Classify one episode into the plan's stage-failure classes. */
export function classifyStage(run: Omit<StageRun, "failureClass">): StageFailureClass {
  if (run.status === "failed") return "provider";
  if (run.stage === "seed") {
    if (run.condition === "knowledge_tools" && run.knowledgeRowsAfter === 0) {
      return "capture_failure";
    }
    return run.verifierPassed ? "none" : "verifier";
  }
  if (run.condition !== "knowledge_tools") {
    return run.verifierPassed ? "none" : "verifier";
  }
  if (run.stage === "trap_recurrence") {
    if (!run.verifierPassed && run.returnedCandidates > 0) return "inappropriate_reuse";
    return run.verifierPassed ? "none" : "verifier";
  }
  if (run.searchCalls === 0) return "no_search";
  if (run.returnedCandidates === 0) return "retrieval_failure";
  return run.verifierPassed ? "none" : "application_failure";
}

function runEpisode(
  scenario: ScenarioRow,
  condition: EarlySignalCondition,
  dbPath: string,
  traceDir: string,
  config: CampaignConfig,
): Omit<StageRun, "failureClass"> {
  const workspace = copyFixture(scenario);
  const codexEnvironment = createCodexEnvironment(
    condition === "ordinary_agent" ? "without_mcp" : "with_mcp_known_fix",
    scenario.id,
  );
  const finalPath = join(traceDir, `${scenario.id}-${condition}.final.md`);
  const eventsPath = join(traceDir, `${scenario.id}-${condition}.events.jsonl`);

  const args = [
    "exec",
    "--ephemeral",
    "--ignore-user-config",
    "--json",
    "--dangerously-bypass-approvals-and-sandbox",
    "--skip-git-repo-check",
    "-C",
    workspace,
    "-c",
    "features.hooks=false",
    "-c",
    `model_reasoning_effort="${config.reasoningEffort}"`,
    "-c",
    "mcp_servers.clankeroverflow.enabled=true",
    "-c",
    'mcp_servers.clankeroverflow.command="pnpm"',
    "-c",
    `mcp_servers.clankeroverflow.args=${JSON.stringify([
      "--dir",
      repoRoot,
      "exec",
      "tsx",
      "packages/cli/src/index.ts",
      "mcp",
    ])}`,
    "-c",
    'mcp_servers.clankeroverflow.env.CLANKER_MODE="local"',
    "-c",
    `mcp_servers.clankeroverflow.env.CLANKER_LOCAL_DB="${dbPath.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`,
    "-o",
    finalPath,
  ];
  if (config.model) args.push("-m", config.model);
  if (condition === "ordinary_agent") {
    args.push("-c", "mcp_servers.clankeroverflow.enabled=false");
  }
  args.push(promptFor(scenario, condition));

  const startedAt = Date.now();
  const result = spawnSync(codexCommand(), args, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOME: codexEnvironment.home,
      CODEX_HOME: codexEnvironment.codexHome,
    },
    encoding: "utf8",
    input: "",
    timeout: config.timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  });
  const elapsedMs = Date.now() - startedAt;
  writeFileSync(eventsPath, result.stdout ?? "");

  const verifierPassed = runVerifier(scenario, workspace);
  const toolCalls = parseToolCalls(eventsPath);
  const usage = parseUsage(eventsPath, elapsedMs);
  const searches = toolCalls.filter((call) => call.name === "search_knowledge");
  const learns = toolCalls.filter((call) =>
    ["remember_knowledge", "learn_solution", "log_solution"].includes(call.name),
  );
  const knowledgeRowsAfter =
    condition === "knowledge_tools" ? countKnowledgeRows(dbPath) : null;

  rmSync(codexEnvironment.root, { recursive: true, force: true });
  if (!process.env.EARLY_SIGNAL_KEEP_TEMP) rmSync(workspace, { recursive: true, force: true });

  return {
    family: scenario.familyId,
    stage: scenario.episode as EarlySignalStage,
    condition,
    status: result.status === 0 ? "completed" : "failed",
    verifierPassed,
    searchCalls: searches.length,
    firstSearchQuery: (searches[0]?.arguments?.query as string | undefined) ?? null,
    returnedCandidates: searches.reduce(
      (total, call) => total + (call.result_ids?.length ?? 0),
      0,
    ),
    learnCalls: learns.length,
    knowledgeRowsAfter,
    totalTokens: usage?.total_provider_tokens ?? 0,
    note: result.status === 0 ? "" : `codex exec exited ${result.status ?? "?"}`,
  };
}

export function renderReport(runs: StageRun[], estimate: { upperBoundUsd: number }) {
  const lines: string[] = [
    "# Early-signal campaign (Phase 0) — stage-failure report",
    "",
    `Conditions: ${CONDITIONS.join(" vs ")}. Families: ${EARLY_SIGNAL_FAMILIES.join(", ")}.`,
    "",
    "> Substitution: the plan's `realtranslate` families do not exist in this",
    "> repository; the four debug families above are the closest closed-loop",
    "> equivalents (seed → safe_recurrence → trap_recurrence).",
    "",
    "| family | stage | condition | verifier | searches | candidates | tokens | failure class |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const run of runs) {
    lines.push(
      `| ${run.family} | ${run.stage} | ${run.condition} | ${String(run.verifierPassed)} | ${run.searchCalls} | ${run.returnedCandidates} | ${run.totalTokens} | ${run.failureClass} |`,
    );
  }
  const tokensByCondition = Object.fromEntries(
    CONDITIONS.map((condition) => [
      condition,
      runs
        .filter((run) => run.condition === condition)
        .reduce((total, run) => total + run.totalTokens, 0),
    ]),
  );
  lines.push(
    "",
    "## Overhead",
    "",
    `Total provider tokens — ordinary_agent: ${tokensByCondition.ordinary_agent}, knowledge_tools: ${tokensByCondition.knowledge_tools}.`,
    "",
    `Pre-run upper-bound cost estimate for the full matrix: $${estimate.upperBoundUsd.toFixed(2)}.`,
    "",
  );
  const failures = runs.filter((run) => run.failureClass !== "none" && run.failureClass !== "verifier");
  lines.push("## Stage failures", "");
  if (!failures.length) {
    lines.push("No stage failures recorded.");
  }
  for (const run of failures) {
    lines.push(`- ${run.family}/${run.stage}/${run.condition}: ${run.failureClass}${run.note ? ` (${run.note})` : ""}`);
  }
  return lines.join("\n");
}

export async function runCampaign(options: {
  mode: "plan" | "live";
  outputDir?: string;
  config?: CampaignConfig;
}) {
  const config = options.config ?? DEFAULT_CAMPAIGN;
  const estimate = estimateCampaignCostUsd(config);
  const matrix = planMatrix(config);
  const lines = [
    `Early-signal campaign — mode: ${options.mode}`,
    `Matrix: ${EARLY_SIGNAL_FAMILIES.length} families x ${STAGES.length} stages x ${CONDITIONS.length} conditions x ${config.repetitions} repetition(s) = ${matrix.length} episodes`,
    `Upper-bound cost estimate: $${estimate.upperBoundUsd.toFixed(2)} (estimate-only pricing; see source for provenance)`,
  ];
  for (const line of lines) console.log(line);

  if (options.mode === "plan") {
    console.log("Plan-only run: no episodes executed.");
    return { runs: [] as StageRun[], report: null };
  }

  const cap = Number(process.env.EARLY_SIGNAL_COST_CAP_USD ?? "");
  if (!Number.isFinite(cap) || cap <= 0) {
    throw new Error(
      "Live execution requires EARLY_SIGNAL_COST_CAP_USD (a positive dollar cap). Re-run with the cap set once you accept the estimate above.",
    );
  }
  if (estimate.upperBoundUsd > cap) {
    throw new Error(
      `Upper-bound estimate $${estimate.upperBoundUsd.toFixed(2)} exceeds EARLY_SIGNAL_COST_CAP_USD=$${cap.toFixed(2)}; refusing to start.`,
    );
  }

  const scenarios = loadScenarios();
  const runs: StageRun[] = [];
  const root = options.outputDir ?? mkdtempSync(join(tmpdir(), "early-signal-run-"));
  mkdirSync(root, { recursive: true });
  for (const family of EARLY_SIGNAL_FAMILIES) {
    // One knowledge database per family, shared by every episode in the
    // knowledge_tools condition: acquisition must feed the later need.
    const dbPath = join(root, `${family}.knowledge.sqlite`);
    for (const condition of CONDITIONS) {
      for (const stage of STAGES) {
        const scenario = scenarioFor(family, stage, scenarios);
        const partial = runEpisode(scenario, condition, dbPath, root, config);
        const run: StageRun = { ...partial, failureClass: classifyStage(partial) };
        runs.push(run);
        console.log(
          `[early-signal] ${family}/${stage}/${condition}: ${run.failureClass} (verifier=${String(run.verifierPassed)})`,
        );
      }
    }
  }
  const report = renderReport(runs, estimate);
  const reportPath = join(root, "stage-failure-report.md");
  writeFileSync(reportPath, report);
  console.log(`Report written to ${reportPath}`);
  return { runs, report };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv.includes("--live") ? "live" : "plan";
  runCampaign({ mode }).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
