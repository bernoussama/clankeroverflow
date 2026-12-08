import { homedir } from "node:os";
import { join } from "node:path";

import type { Command } from "commander";

import { resolveConfig, type ServerConfig } from "../mcp/config";
import { LocalKnowledgeBackend } from "../mcp/knowledge";
import { acquireLock, releaseLock } from "../sessions/capture";
import { repoKey } from "../sessions/repo-key";
import { openSessionsDb } from "../sessions/store";
import { dataDir, dreamWorkDir, personalKnowledgeDbPath } from "./paths";
import { refreshTeamIndexSafely } from "../memory/team-index";
import { defaultModel, createRunner, resolveAgent, type DreamRunner } from "./runners";
import { runDream, type DreamReport } from "./run";
import { detectOnBattery, shouldDream } from "./trigger";
import { ensureDreamState, pendingRepos } from "./state";

const STALE_LOCK_MS = 30 * 60_000;

function printReport(report: DreamReport, dryRun: boolean) {
  for (const batch of report.batches) {
    const c = batch.counts;
    console.log(
      `${batch.repo}: ${batch.messages} messages -> ${batch.output.ops.length} op(s)` +
        (dryRun
          ? " (dry run)"
          : `: +${c.remembered} ~${c.revised} -${c.retracted}, ${c.duplicates} duplicate, ${c.denied} denied, ${c.conflicts} conflict, ${c.failed} failed`),
    );
    if (dryRun) {
      for (const op of batch.output.ops) {
        const label = op.op === "remember" ? `${op.kind}: ${op.title}` : `${op.id}: ${op.reason}`;
        console.log(`  ${op.op} ${label} [${op.evidence.join(",")}]`);
        if (op.op !== "retract") console.log(`    ${op.content.replace(/\n/g, "\n    ")}`);
      }
      console.log(`  index ${batch.output.index.join(", ")}`);
    }
    for (const reason of batch.output.rejected) console.log(`  rejected: ${reason}`);
    for (const error of batch.errors) console.log(`  ${error}`);
  }
  if (report.batches.length === 0 && !report.error) console.log("Nothing to dream about.");
  if (report.error) console.error(`Dream stopped: ${report.error}`);
}

export type DreamCommandOptions = {
  repo?: string;
  dryRun?: boolean;
  maxBatches?: number;
  ifDue?: boolean;
};

export type DreamCommandDeps = {
  home?: string;
  onBattery?: () => boolean;
  /** Test seam; defaults to the user's agent CLI. */
  runner?: DreamRunner;
  /** Test seam for the grounding check; with a test runner and no checker, the check is off. */
  checker?: DreamRunner;
};

/**
 * One dream pass. By hand it ignores `dream.enabled`, the interval and battery;
 * `ifDue` applies them all (hooks). Throws on setup errors; a model failure is
 * reported in the result. Also refreshes the team index at the end.
 */
export async function runDreamCommand(
  config: ServerConfig,
  options: DreamCommandOptions,
  deps: DreamCommandDeps = {},
): Promise<{ ran: boolean; report?: DreamReport }> {
  const home = deps.home ?? process.env.HOME ?? homedir();
  const settings = config.dream;
  const ifDue = Boolean(options.ifDue);
  if (ifDue && !settings.enabled) return { ran: false };

  let runner = deps.runner;
  let checker = deps.checker;
  let agent: string = "fake";
  let model = "fake";
  if (!runner) {
    const resolved = resolveAgent(settings.agent);
    if (!resolved)
      throw new Error(
        "No agent CLI found: install claude, codex, or opencode, or set dream.agent.",
      );
    agent = resolved;
    model = settings.model || defaultModel(resolved);
    runner = createRunner(resolved, { cwd: dreamWorkDir(home), model });
    // Same agent and model check every response: in the eval this lifted fully
    // supported notes from 64% to 86% for about one extra call per batch.
    checker = runner;
  }

  const lockPath = join(dataDir(home), "dream.lock");
  if (!acquireLock(lockPath, STALE_LOCK_MS)) {
    console.log("Another dream is already running.");
    return { ran: false };
  }
  const db = openSessionsDb(config.sessionsDbPath);
  try {
    ensureDreamState(db);
    const explicit = options.repo ? repoKey(options.repo) : repoKey(process.cwd());
    if (options.repo && !explicit)
      throw new Error(`${options.repo} is not inside a git repository.`);
    const onBattery = ifDue ? (deps.onBattery ?? detectOnBattery)() : false;
    const repos = pendingRepos(db, dreamWorkDir(home))
      .filter((r) => ifDue || !explicit || r.repo === explicit)
      .filter(
        (r) =>
          shouldDream({
            newMessages: r.newMessages,
            lastRunAt: r.lastRunAt,
            onBattery,
            manual: !ifDue,
            minNewMessages: settings.minNewMessages,
            minIntervalHours: settings.minIntervalHours,
          }).run,
      )
      .map((r) => r.repo);
    if (repos.length === 0) {
      if (!ifDue) console.log("Nothing to dream about.");
      return { ran: false };
    }

    const dryRun = Boolean(options.dryRun);
    const report = await runDream({
      home,
      db,
      repos,
      dryRun,
      maxBatches: options.maxBatches ?? 5,
      // Three repos at once: in the eval, 5-way parallel cut DeepSeek's wall time 2.4x with no rate limits.
      concurrency: 3,
      runner,
      checker,
      personalDbPath: personalKnowledgeDbPath(home),
      openBackend: () => new LocalKnowledgeBackend({ dbPath: personalKnowledgeDbPath(home) }),
      provenance: { agent, model },
      lockPath,
    });
    printReport(report, dryRun);
    if (!dryRun) refreshTeamIndexSafely(config, home);
    return { ran: true, report };
  } finally {
    db.close();
    releaseLock(lockPath);
  }
}

/** `clanker dream`. */
export function registerDreamCommand(program: Command) {
  program
    .command("dream")
    .description("Distill captured sessions into personal repo notes with your agent CLI")
    .option("--repo <path>", "Repository to dream about (default: current repo, else all)")
    .option("--dry-run", "Print proposed notes without applying them")
    .option("--max-batches <n>", "Model calls per run", "5")
    .option("--if-due", "Only run when enabled, enough new messages exist, and not on battery")
    .action(async (options) => {
      try {
        const { report } = await runDreamCommand(resolveConfig(), {
          repo: options.repo,
          dryRun: options.dryRun,
          ifDue: options.ifDue,
          maxBatches: Number(options.maxBatches),
        });
        if (report?.error) process.exitCode = 1;
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
      }
    });
}
