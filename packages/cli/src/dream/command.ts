import { homedir } from "node:os";
import { join } from "node:path";

import type { Command } from "commander";

import { resolveConfig } from "../mcp/config";
import { LocalKnowledgeBackend } from "../mcp/knowledge";
import { acquireLock, releaseLock } from "../sessions/capture";
import { repoKey } from "../sessions/repo-key";
import { openSessionsDb } from "../sessions/store";
import { dataDir, dreamWorkDir, personalKnowledgeDbPath } from "./paths";
import { defaultModel, createRunner, resolveAgent } from "./runners";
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
          : `: +${c.remembered} ~${c.revised} -${c.retracted}, ${c.duplicates} duplicate, ${c.denied} denied, ${c.failed} failed`),
    );
    if (dryRun) {
      for (const op of batch.output.ops) {
        const label = op.op === "remember" ? `${op.kind}: ${op.title}` : `${op.id}: ${op.reason}`;
        console.log(`  ${op.op} ${label} [${op.evidence.join(",")}]`);
        if (op.op !== "retract") console.log(`    ${op.content.replace(/\n/g, "\n    ")}`);
      }
      for (const entry of batch.output.index) console.log(`  index ${entry.noteRef}: ${entry.text}`);
    }
    for (const reason of batch.output.rejected) console.log(`  rejected: ${reason}`);
    for (const error of batch.errors) console.log(`  failed: ${error}`);
  }
  if (report.batches.length === 0 && !report.error) console.log("Nothing to dream about.");
  if (report.error) console.error(`Dream stopped: ${report.error}`);
}

/**
 * `clanker dream`: distill captured sessions into personal notes. By hand it
 * ignores `dream.enabled`, the interval and battery; `--if-due` applies them all
 * (for hooks).
 */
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
        const config = resolveConfig();
        const home = process.env.HOME ?? homedir();
        const settings = config.dream;
        const ifDue = Boolean(options.ifDue);
        if (ifDue && !settings.enabled) return;

        const agent = resolveAgent(settings.agent);
        if (!agent) throw new Error("No agent CLI found: install claude or codex, or set dream.agent.");
        const model = settings.model || defaultModel(agent);

        const lockPath = join(dataDir(home), "dream.lock");
        if (!acquireLock(lockPath, STALE_LOCK_MS)) {
          console.log("Another dream is already running.");
          return;
        }
        const db = openSessionsDb(config.sessionsDbPath);
        try {
          ensureDreamState(db);
          const explicit = options.repo ? repoKey(options.repo) : repoKey(process.cwd());
          if (options.repo && !explicit) throw new Error(`${options.repo} is not inside a git repository.`);
          const onBattery = ifDue ? detectOnBattery() : false;
          const repos = pendingRepos(db, dreamWorkDir(home))
            .filter((r) => (ifDue || !explicit || r.repo === explicit))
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
            return;
          }

          const dryRun = Boolean(options.dryRun);
          const report = await runDream({
            home,
            db,
            repos,
            dryRun,
            maxBatches: Number(options.maxBatches),
            runner: createRunner(agent, { cwd: dreamWorkDir(home), model }),
            personalDbPath: personalKnowledgeDbPath(home),
            openBackend: () => new LocalKnowledgeBackend({ dbPath: personalKnowledgeDbPath(home) }),
            provenance: { agent, model },
            lockPath,
          });
          printReport(report, dryRun);
          if (report.error) process.exitCode = 1;
        } finally {
          db.close();
          releaseLock(lockPath);
        }
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
      }
    });
}
