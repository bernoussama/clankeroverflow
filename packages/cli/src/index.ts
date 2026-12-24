#!/usr/bin/env node

import { Command } from "commander";
import fs from "fs/promises";
import path from "path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import packageJson from "../package.json";
import { searchWithAutoFallback } from "./mcp/auto-search.js";
import type { SearchMode } from "./mcp/backend.js";
import {
  getConfigPath,
  modeForSource,
  readPersistedConfig,
  resolveConfig,
  toPersistedConfig,
  writePersistedConfig,
  type BackendSource,
} from "./mcp/config.js";
import { createSolutionBackend } from "./mcp/create-backend.js";
import { startMcpServer } from "./mcp/server.js";
import { formatSearchResults } from "./mcp/format.js";
import { FtsQuerySyntaxError, LocalBackend } from "./mcp/local-backend.js";
import {
  exportLocalSolutions,
  gitRepoRoot,
  learnSolution,
  syncPendingSolutions,
  syncRepoSolutions,
} from "./learn.js";
import { safeErrorMessage, sanitizeText } from "./mcp/sanitize.js";
import { formatKnowledgeDoctor, gatherKnowledgeDoctor } from "./mcp/doctor.js";
import { migrateSolutionsToKnowledge } from "./mcp/solutions-migration.js";
import { EvidenceLedger, recentEvidenceIdsForSession } from "./mcp/evidence-ledger.js";
import { openLocalDb } from "./mcp/local-db.js";
import { hasSetupFailures, setupAgents, type Agent, type SkillSelection } from "./setup.js";
import { runHookEvent, type HookAdapter, type HookEventName } from "./hooks/controller.js";
import { registerDreamCommand, runDreamCommand } from "./dream/command.js";
import { HOOKS_DISABLED_ENV } from "./dream/paths.js";
import { readMemoryContext } from "./memory/inject.js";
import { refreshTeamIndexSafely, syncKnowledgeMirror } from "./memory/team-index.js";
import { currentRepo, runCapture, spawnCapture } from "./sessions/run.js";
import { readSession, searchSessions } from "./sessions/search.js";
import { openSessionsDb } from "./sessions/store.js";
import { registerMemoryCommands } from "./memory/commands.js";
import pc from "picocolors";

type CreateProgramOptions = {
  startMcpServer?: () => Promise<void>;
};

function formatLocalStatus(dbPath: string, status: Awaited<ReturnType<LocalBackend["status"]>>) {
  return [
    pc.bold("ClankerOverflow local status"),
    `SQLite: ${pc.cyan(dbPath)}`,
    `Solutions: ${status.totalSolutions}`,
    `Integrity: ${status.integrity ? pc.green("ok") : pc.red("failed")}`,
    `FTS5: ${status.fts5 ? pc.green("available") : pc.red("unavailable")}`,
  ].join("\n");
}

function formatDoctor(checks: Array<{ name: string; ok: boolean; detail: string }>) {
  return [
    pc.bold("ClankerOverflow local doctor"),
    ...checks.map((check) => {
      const mark = check.ok ? pc.green("✔") : pc.yellow("!");
      return `${mark} ${check.name}: ${check.detail}`;
    }),
  ].join("\n");
}

/** Parse an optional integer flag; throws a clear error for anything else. */
function parseIntegerOption(flag: string, value: string | undefined) {
  if (value === undefined) return undefined;
  if (!/^-?\d+$/.test(value.trim())) throw new Error(`${flag} must be an integer`);
  return Number(value);
}

const SEARCH_LIMIT_MIN = 1;
const SEARCH_LIMIT_MAX = 20;
/** Sessions are cheap to list; callers that read many (benchmarks, RAG) may ask for more. */
const SESSIONS_SEARCH_LIMIT_MAX = 50;

function parseSearchLimit(value: string, max = SEARCH_LIMIT_MAX) {
  const limit = Number(value);
  if (!Number.isInteger(limit)) {
    console.error(pc.red(pc.bold("✖ Error: ")) + pc.red("--limit must be an integer"));
    process.exit(1);
  }
  if (limit < SEARCH_LIMIT_MIN || limit > max) {
    console.error(
      pc.red(pc.bold("✖ Error: ")) +
        pc.red(`--limit must be between ${SEARCH_LIMIT_MIN} and ${max}`),
    );
    process.exit(1);
  }
  return limit;
}

function parseSearchQuery(value: string) {
  if (!value || !value.trim()) {
    console.error(pc.red(pc.bold("✖ Error: ")) + pc.red("search query must not be empty"));
    process.exit(1);
  }
  return value;
}

/**
 * When a positional argument (like a search query) starts with `-`, commander
 * treats it as an unknown option. Detect that case and point the user at the
 * `--` separator so they can still search for `-1`, `v2.0-beta-1`, etc.
 */
function enhanceLeadingDashError(error: unknown): void {
  if (!(error instanceof Error)) return;
  const commanderError = error as Error & { code?: string };
  if (commanderError.code !== "commander.unknownOption") return;
  // The offending token appears in the message, e.g. `error: unknown option '-1'`.
  const tokenMatch = error.message.match(/unknown option '(.+)'/);
  const token = tokenMatch?.[1];
  if (!token || !token.startsWith("-")) return;
  if (token === "-h" || token === "--help" || token === "-V" || token === "--version") return;
  console.error(pc.yellow(`Tip: "${token}" looks like a search query, not a flag.`));
  console.error(
    pc.yellow(`     Use "--" to separate options from the query:  clanker search -- ${token}`),
  );
}

function parseSearchMode(value: string) {
  const mode = value as SearchMode;
  if (!["auto", "keyword"].includes(mode)) {
    console.error(
      pc.red(pc.bold("✖ Error: ")) +
        pc.red("semantic and hybrid search were removed in v2; use --mode auto or keyword"),
    );
    process.exit(1);
  }
  return mode;
}

function parseBackendSource(value: string): BackendSource {
  if (!["configured", "local", "remote"].includes(value)) {
    throw new Error("--source must be configured, local, or remote");
  }
  return value as BackendSource;
}

async function readHookStdin() {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function resolveCliConfig(...args: Parameters<typeof resolveConfig>) {
  const config = resolveConfig(...args);
  for (const warning of config.migrationWarnings) console.error(pc.yellow(warning));
  return config;
}

async function setConfigValue(key: string, value: string) {
  const resolved = resolveCliConfig();
  const persisted = readPersistedConfig() ?? toPersistedConfig(resolved);
  switch (key) {
    case "mode":
      if (value !== "local" && value !== "remote") throw new Error("mode must be local or remote");
      persisted.mode = value;
      break;
    case "local.databasePath":
      persisted.local.databasePath = value;
      break;
    case "remote.serverUrl":
      persisted.remote.serverUrl = value;
      break;
    case "remote.webUrl":
      persisted.remote.webUrl = value;
      break;
    case "remote.workspaceUrl":
      persisted.remote.workspaceUrl = value;
      break;
    case "remote.workspaceId":
      persisted.remote.workspaceId = value;
      break;
    case "remote.installationId":
      persisted.remote.installationId = value;
      break;
    case "repositoryId":
      persisted.repositoryId = value;
      break;
    case "sessions.capture":
      if (value !== "true" && value !== "false") {
        throw new Error("sessions.capture must be true or false");
      }
      persisted.sessions.capture = value === "true";
      break;
    case "sessions.ignoreCwds":
      persisted.sessions.ignoreCwds = value
        .split(",")
        .map((dir) => dir.trim())
        .filter(Boolean);
      break;
    case "dream.enabled":
      if (value !== "true" && value !== "false") {
        throw new Error("dream.enabled must be true or false");
      }
      persisted.dream.enabled = value === "true";
      break;
    case "dream.agent":
      if (value !== "auto" && value !== "claude" && value !== "codex" && value !== "opencode") {
        throw new Error("dream.agent must be auto, claude, codex, or opencode");
      }
      persisted.dream.agent = value;
      break;
    case "dream.model":
      persisted.dream.model = value;
      break;
    case "dream.minNewMessages": {
      const n = Number(value);
      if (!Number.isInteger(n) || n <= 0)
        throw new Error("dream.minNewMessages must be a positive integer");
      persisted.dream.minNewMessages = n;
      break;
    }
    case "dream.minIntervalHours": {
      const n = Number(value);
      if (value.trim() === "" || !Number.isFinite(n) || n < 0) {
        throw new Error("dream.minIntervalHours must be a number of hours, 0 or more");
      }
      persisted.dream.minIntervalHours = n;
      break;
    }
    default:
      throw new Error(
        "unknown setting; use mode, local.databasePath, remote.serverUrl, remote.webUrl, remote.workspaceUrl, remote.workspaceId, remote.installationId, repositoryId, sessions.capture, sessions.ignoreCwds, dream.enabled, dream.agent, dream.model, dream.minNewMessages, or dream.minIntervalHours",
      );
  }
  return writePersistedConfig(persisted);
}

async function searchAndPrint(
  backend: Pick<ReturnType<typeof createSolutionBackend>, "search">,
  input: {
    query: string;
    limit: number;
    mode: SearchMode;
    source?: "local" | "remote";
  },
) {
  const searchResult = await searchWithAutoFallback(backend, input);
  const sanitized = searchResult.results.map((result) => ({
    id: result.id,
    problem: sanitizeText(result.problem, "problem").value,
    solution: sanitizeText(result.solution, "solution").value,
    score: result.score,
    tags: result.tags ? sanitizeText(result.tags, "tags").value : null,
    status: result.status,
    confidence: result.confidence,
    scope: result.scope,
    whyMatched: result.whyMatched
      ? sanitizeText(result.whyMatched, "why_matched").value
      : undefined,
  }));
  const sanitizedAttempts = searchResult.attempts.map((attempt) => ({
    ...attempt,
    error: attempt.error ? sanitizeText(attempt.error, "search_error").value : undefined,
  }));

  const formatted = formatSearchResults(sanitized, sanitizedAttempts);
  console.log(input.source ? `Source: ${input.source}\n${formatted}` : formatted);
}

export function createProgram(options: CreateProgramOptions = {}) {
  const program = new Command();
  const runMcpServer = options.startMcpServer ?? startMcpServer;

  // Attach the exit override before defining any subcommand so it propagates to
  // them (subcommands capture the callback when they are created).
  program.exitOverride((error: Error & { code?: string }) => {
    enhanceLeadingDashError(error);
    if (error.code === "commander.help" || error.code === "commander.version") {
      process.exit(0);
    }
    process.exit(1);
  });

  program
    .name("clanker")
    .description("ClankerOverflow CLI - Search and learn reusable fixes for AI coding agents")
    .version(packageJson.version);

  program
    .command("log")
    .description("Log one verified, generic, reusable solution to ClankerOverflow")
    .option("-p, --problem <text>", "The problem description")
    .option("-s, --solution <text>", "The solution details")
    .option("-t, --tags <text>", "Comma-separated tags (e.g., react,nextjs)")
    .option(
      "-f, --file <path>",
      "Path to a markdown file containing the solution. If used, --problem is still required but --solution is ignored.",
    )
    .action(async (options) => {
      try {
        if (!options.problem) {
          console.error(pc.red(pc.bold("✖ Error: ")) + pc.red("--problem is required."));
          process.exit(1);
        }

        let solutionText = options.solution;

        if (options.file) {
          const filePath = path.resolve(process.cwd(), options.file);
          try {
            solutionText = await fs.readFile(filePath, "utf-8");
          } catch {
            console.error(
              pc.red(pc.bold("✖ Error: ")) + pc.red("Could not read the requested solution file."),
            );
            process.exit(1);
          }
        }

        if (!solutionText) {
          console.error(
            pc.red(pc.bold("✖ Error: ")) + pc.red("Either --solution or --file is required."),
          );
          process.exit(1);
        }

        const config = resolveCliConfig();
        const backend = new LocalBackend(config.localDbPath);
        try {
          const result = await backend.log({
            problem: options.problem,
            solution: solutionText,
            tags: options.tags,
          });
          console.log(
            pc.green(pc.bold("✔ Success!")) +
              ` Compatibility solution stored locally as legacy_unverified: ${pc.cyan(result.id)}`,
          );
          if (result.warning) console.log(pc.yellow(result.warning));
        } finally {
          backend.close();
        }
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error logging solution:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  const learnCommand = program
    .command("learn")
    .description("Learn one verified reusable Q/A fix into the private repo StackOverflow")
    .option("-p, --problem <text>", "Concrete searchable problem statement")
    .option("--root-cause <text>", "Reusable root cause")
    .option("-s, --solution <text>", "Verified fix steps")
    .option("-v, --verification <text>", "Command, test, build, or behavior that passed")
    .option("-t, --tags <text>", "Comma-separated tags")
    .option("--fingerprints <text>", "Comma-separated error codes, packages, or symptoms")
    .option("--framework <text>", "Framework/library context")
    .option("--package-manager <text>", "Package manager context")
    .option("--runtime <text>", "Runtime/deployment context")
    .option("--repo-note <text>", "Optional repo-specific note after sanitization")
    .option("--repo <path>", "Repository root for the Markdown mirror")
    .option("--source <source>", "local, remote, or configured", "configured")
    .option("--no-markdown", "Do not write .clankeroverflow/solutions Markdown mirror")
    .option("--no-dedupe", "Skip the pre-log duplicate search")
    .option("--no-upvote-existing", "Do not upvote a matching existing solution")
    .action(async (options) => {
      try {
        const config = resolveCliConfig();
        const result = await learnSolution(
          {
            problem: options.problem,
            rootCause: options.rootCause,
            solution: options.solution,
            verification: options.verification,
            tags: options.tags,
            fingerprints: options.fingerprints,
            framework: options.framework,
            packageManager: options.packageManager,
            runtime: options.runtime,
            repoNote: options.repoNote,
          },
          {
            config,
            source: parseBackendSource(options.source),
            repoRoot: options.repo ? path.resolve(process.cwd(), options.repo) : gitRepoRoot(),
            mirror: options.markdown,
            dedupe: options.dedupe,
            upvoteExisting: options.upvoteExisting,
          },
        );

        if (result.status === "duplicate") {
          console.log(
            pc.yellow(pc.bold("↻ Existing solution matched")) +
              ` ${pc.cyan(result.id)} (${result.source}); no duplicate logged.`,
          );
        } else if (result.status === "queued") {
          console.log(
            pc.yellow(pc.bold("⏳ Captured locally")) +
              ` and queued for remote publication: ${pc.cyan(result.id)}`,
          );
        } else {
          console.log(
            pc.green(pc.bold("✔ Learned")) +
              ` Solution learned ${result.source === "local" ? "locally" : "remotely"}: ${pc.cyan(result.id)}`,
          );
        }
        if (result.repoNotePath) {
          console.log(`Markdown note: ${pc.cyan(result.repoNotePath)}`);
        }
        for (const warning of result.warnings) {
          console.log(pc.yellow(warning));
        }
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error learning solution:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  learnCommand
    .command("sync")
    .description("Import .clankeroverflow/solutions/*.md into the local ClankerOverflow DB")
    .option("--repo <path>", "Repository root containing .clankeroverflow/solutions")
    .option("--source <source>", "local, remote, or configured")
    .option("--no-dedupe", "Skip the pre-log duplicate search")
    .action(async (options, command) => {
      try {
        const config = resolveCliConfig();
        const parentOptions = learnCommand.opts();
        const repoOption = options.repo ?? parentOptions.repo;
        const childSource = command.getOptionValueSource("source") === "cli";
        const childDedupe = command.getOptionValueSource("dedupe") === "cli";
        const result = await syncRepoSolutions({
          config,
          source: parseBackendSource(
            childSource ? options.source : (parentOptions.source ?? "local"),
          ),
          repoRoot: repoOption ? path.resolve(process.cwd(), repoOption) : gitRepoRoot(),
          dedupe: childDedupe ? options.dedupe : parentOptions.dedupe,
          mirror: false,
        });
        console.log(
          pc.green(pc.bold("✔ Synced")) +
            ` ${result.results.length} repo solution note(s) from ${result.files.length} file(s).`,
        );
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error syncing learned solutions:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  learnCommand
    .command("export")
    .description("Export local ClankerOverflow DB entries to .clankeroverflow/solutions/*.md")
    .option("--repo <path>", "Repository root for .clankeroverflow/solutions")
    .action((options) => {
      try {
        const config = resolveCliConfig();
        const repoOption = options.repo ?? learnCommand.opts().repo;
        const result = exportLocalSolutions({
          config,
          repoRoot: repoOption ? path.resolve(process.cwd(), repoOption) : gitRepoRoot(),
        });
        console.log(
          pc.green(pc.bold("✔ Exported")) +
            ` ${result.paths.length} local solution note(s) to ${pc.cyan(".clankeroverflow/solutions")}.`,
        );
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error exporting learned solutions:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  program
    .command("sync")
    .description(
      "Retry pending local solution publications and evidence operations, and sync team memory",
    )
    .action(async () => {
      try {
        const config = resolveCliConfig();
        const result = await syncPendingSolutions({ config });
        console.log(
          pc.green(pc.bold("✔ Synced")) +
            ` ${result.synced}/${result.attempted} pending operation(s); ${result.remaining} remaining.`,
        );
        for (const warning of result.warnings) console.log(pc.yellow(warning));
        const memory = await syncKnowledgeMirror(config);
        if (memory) {
          console.log(
            pc.green(pc.bold("✔ Memory")) +
              ` pushed ${memory.pushed} queued write(s) (${memory.remaining} remaining), pulled ${memory.pulled} note(s).`,
          );
          for (const warning of memory.warnings) console.log(pc.yellow(`  ${warning}`));
          refreshTeamIndexSafely(config);
        }
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error syncing pending operations:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  program
    .command("search")
    .description("Search for existing solutions")
    .argument("<query>", "The search query")
    .option("-l, --limit <number>", "Number of results to return", "1")
    .option(
      "-m, --mode <mode>",
      "auto (exact keyword, then tiered keyword fallback) or keyword",
      "auto",
    )
    .option("--source <source>", "configured, local, or remote", "configured")
    .action(async (query, options) => {
      try {
        parseSearchQuery(query);
        const limit = parseSearchLimit(options.limit);
        const mode = parseSearchMode(options.mode);
        const config = resolveCliConfig();
        const source = parseBackendSource(options.source);
        const backendMode = modeForSource(config, source);
        const backend = createSolutionBackend(config, backendMode);
        await searchAndPrint(backend, {
          query,
          limit,
          mode,
          source: backendMode,
        });
      } catch (error: any) {
        if (error instanceof FtsQuerySyntaxError) {
          console.error(pc.red(pc.bold("✖ Invalid search syntax:")));
        } else {
          console.error(pc.red(pc.bold("✖ Error searching solutions:")));
        }
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  program
    .command("upvote")
    .description("Upvote a solution")
    .argument("<id>", "The solution ID")
    .option("--source <source>", "configured, local, or remote", "configured")
    .action(async (id, options) => {
      try {
        const config = resolveCliConfig();
        const backend = createSolutionBackend(
          config,
          modeForSource(config, parseBackendSource(options.source)),
        );
        await backend.vote({ id, isUpvote: true });
        console.log(pc.green(pc.bold("▲ Upvoted")) + ` solution ${pc.cyan(id)}`);
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error upvoting solution:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  program
    .command("downvote")
    .description("Downvote a solution")
    .argument("<id>", "The solution ID")
    .option("--source <source>", "configured, local, or remote", "configured")
    .action(async (id, options) => {
      try {
        const config = resolveCliConfig();
        const backend = createSolutionBackend(
          config,
          modeForSource(config, parseBackendSource(options.source)),
        );
        await backend.vote({ id, isUpvote: false });
        console.log(pc.red(pc.bold("▼ Downvoted")) + ` solution ${pc.cyan(id)}`);
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error downvoting solution:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  program
    .command("get-solution")
    .description("Get the full structured solution for a search result ID")
    .argument("<id>", "The solution ID")
    .option("--source <source>", "configured, local, or remote", "configured")
    .action(async (id, options) => {
      try {
        const config = resolveCliConfig();
        const backend = createSolutionBackend(
          config,
          modeForSource(config, parseBackendSource(options.source)),
        );
        try {
          console.log(JSON.stringify(await backend.getSolution(id), null, 2));
        } finally {
          await backend.close();
        }
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error getting solution:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  program
    .command("dismiss")
    .description("Close out a solution for a local episode")
    .requiredOption("--solution-id <id>", "The solution ID")
    .requiredOption("--episode-id <id>", "The episode ID")
    .option("--reason <text>", "Optional sanitized reason")
    .option("--source <source>", "configured, local, or remote", "configured")
    .action(async (options) => {
      try {
        const config = resolveCliConfig();
        const backend = createSolutionBackend(
          config,
          modeForSource(config, parseBackendSource(options.source)),
        );
        try {
          await backend.dismissSolution({
            solutionId: options.solutionId,
            episodeId: options.episodeId,
            reason: options.reason,
          });
        } finally {
          await backend.close();
        }
        console.log(pc.green(pc.bold("✔ Dismissed")) + ` solution ${pc.cyan(options.solutionId)}`);
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error dismissing solution:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  program
    .command("record-use")
    .description("Record explicit applied-use evidence for a solution")
    .requiredOption("--solution-id <id>", "The solution ID")
    .requiredOption("--episode-id <id>", "The episode ID")
    .requiredOption("--outcome <outcome>", "decisive, partial, or ineffective")
    .requiredOption("--applied-summary <text>", "What was applied")
    .requiredOption("--verification-evidence <text>", "Verification evidence")
    .option("--verification-level <level>", "high or medium", "medium")
    .option("--source <source>", "configured, local, or remote", "configured")
    .action(async (options) => {
      try {
        if (!["decisive", "partial", "ineffective"].includes(options.outcome)) {
          throw new Error("--outcome must be decisive, partial, or ineffective");
        }
        if (!["high", "medium"].includes(options.verificationLevel)) {
          throw new Error("--verification-level must be high or medium");
        }
        const config = resolveCliConfig();
        const backend = createSolutionBackend(
          config,
          modeForSource(config, parseBackendSource(options.source)),
        );
        try {
          await backend.recordSolutionUse({
            solutionId: options.solutionId,
            episodeId: options.episodeId,
            outcome: options.outcome,
            appliedSummary: options.appliedSummary,
            verificationEvidence: options.verificationEvidence,
            verificationLevel: options.verificationLevel,
          });
        } finally {
          await backend.close();
        }
        console.log(
          pc.green(pc.bold("✔ Recorded")) +
            ` ${options.outcome} use of solution ${pc.cyan(options.solutionId)}`,
        );
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error recording solution use:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  program
    .command("report-conflict")
    .description("Report a conflict between a solution and the current environment")
    .requiredOption("--solution-id <id>", "The solution ID")
    .option("--episode-id <id>", "The episode ID")
    .requiredOption("--conflict-summary <text>", "Conflict summary")
    .requiredOption("--evidence <text>", "Conflict evidence")
    .option("--source <source>", "configured, local, or remote", "configured")
    .action(async (options) => {
      try {
        const config = resolveCliConfig();
        const backend = createSolutionBackend(
          config,
          modeForSource(config, parseBackendSource(options.source)),
        );
        try {
          await backend.reportSolutionConflict({
            solutionId: options.solutionId,
            episodeId: options.episodeId,
            conflictSummary: options.conflictSummary,
            evidence: options.evidence,
          });
        } finally {
          await backend.close();
        }
        console.log(
          pc.green(pc.bold("✔ Reported")) + ` conflict for solution ${pc.cyan(options.solutionId)}`,
        );
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error reporting solution conflict:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  program
    .command("mcp")
    .description("Start the ClankerOverflow MCP server over stdio")
    .action(async () => {
      await runMcpServer();
    });

  program
    .command("capture")
    .description(
      "Record new Claude Code and Codex session messages into the local sessions database",
    )
    .option("--db <path>", "Sessions database path")
    .option("--dream-if-due", "After capturing, dream when due (used by session-end hooks)")
    .action(async (options) => {
      try {
        const config = resolveCliConfig();
        if (!config.sessionsCapture) {
          console.log(
            "Session capture is off. Enable it with `clanker setup --session-capture` or `clanker config set sessions.capture true`.",
          );
          return;
        }
        const result = runCapture(config, options.db);
        if (result.locked) {
          console.log("Another capture is already running.");
          return;
        }
        console.log(
          `Scanned ${result.files} transcript file(s), stored ${result.newMessages} new message(s) in ${result.ms}ms.`,
        );
        // Already a detached background process, so dream in-process; the dream
        // lock, interval, battery and message-count checks decide.
        if (options.dreamIfDue) {
          try {
            await runDreamCommand(config, { ifDue: true });
          } catch (error) {
            console.error(safeErrorMessage(error));
          }
        }
        // Pull what other machines and teammates saved before indexing; best-effort.
        try {
          await syncKnowledgeMirror(config);
        } catch (error) {
          console.error(safeErrorMessage(error));
        }
        refreshTeamIndexSafely(config);
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error capturing sessions:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  registerDreamCommand(program);

  const sessions = program.command("sessions").description("Search captured agent sessions");

  sessions
    .command("search")
    .description("Search captured sessions in the current repo (or all repos)")
    .argument("<query>", "Words to find")
    .option("--all-repos", "Search every captured repository")
    .option("-l, --limit <number>", "Number of sessions to return", "10")
    .option("--db <path>", "Sessions database path")
    .action((query, options) => {
      try {
        parseSearchQuery(query);
        const limit = parseSearchLimit(options.limit, SESSIONS_SEARCH_LIMIT_MAX);
        const repo = currentRepo();
        if (!options.allRepos && !repo) {
          throw new Error("not inside a git repository; use --all-repos");
        }
        const config = resolveCliConfig();
        const db = openSessionsDb(options.db ?? config.sessionsDbPath);
        try {
          const hits = searchSessions(db, { query, repo, allRepos: options.allRepos, limit });
          if (!hits.length) console.log("No matching sessions.");
          for (const hit of hits) {
            console.log(
              `${pc.cyan(hit.sessionId)}  ${hit.title ?? "(untitled)"}  ${pc.dim(`${hit.date ?? "?"} ${hit.repo ?? ""}`)}`,
            );
            console.log(`  ${pc.dim(hit.messageId)}  ${hit.snippet.replaceAll("\n", " ")}`);
          }
        } finally {
          db.close();
        }
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error searching sessions:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  sessions
    .command("read")
    .description("Read messages of one captured session")
    .argument("<id>", "Session id from `clanker sessions search`")
    .option("--query <text>", "Show the best-matching messages in this session, with neighbours")
    .option("--around <messageId>", "Open the page centered on this message")
    .option("--start <n>", "Zero-based message index; negative counts from the end")
    .option("-l, --limit <n>", "Messages per page")
    .option("--all-repos", "Read sessions from any repository")
    .option("--db <path>", "Sessions database path")
    .action((id, options) => {
      try {
        const start = parseIntegerOption("--start", options.start);
        const pageLimit = parseIntegerOption("--limit", options.limit);
        const repo = currentRepo();
        if (!options.allRepos && !repo) {
          throw new Error("not inside a git repository; use --all-repos");
        }
        const config = resolveCliConfig();
        const db = openSessionsDb(options.db ?? config.sessionsDbPath);
        try {
          const page = readSession(db, {
            id,
            repo,
            allRepos: options.allRepos,
            query: options.query?.trim() || undefined,
            around: options.around,
            start: start,
            limit: pageLimit,
          });
          if (!page) {
            console.log("Session not found in this scope (try --all-repos).");
            return;
          }
          console.log(
            pc.bold(`${page.session.title ?? "(untitled)"}`) +
              pc.dim(
                options.query
                  ? ` ${page.session.id} ${page.messages.length ? "best matches, best first" : "no matches"} of ${page.total} messages`
                  : ` ${page.session.id} messages ${page.start + 1}-${page.start + page.messages.length} of ${page.total}`,
              ),
          );
          for (const m of page.messages) {
            console.log(
              `\n${pc.dim(`[${m.id}]`)}${options.query ? pc.dim(` #${m.index + 1}`) : ""} ${pc.bold(m.role)}${m.toolName ? ` (${m.toolName})` : ""}\n${m.text}`,
            );
          }
        } finally {
          db.close();
        }
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error reading session:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  const configCommand = program
    .command("config")
    .description("Inspect or update persisted settings");

  configCommand
    .command("show", { isDefault: true })
    .description("Show the effective non-secret configuration")
    .option("--json", "Print machine-readable JSON")
    .action((options) => {
      try {
        const config = resolveCliConfig();
        const output = {
          configPath: config.configPath,
          persisted: config.hasPersistedConfig,
          mode: config.mode,
          local: {
            databasePath: config.localDbPath,
          },
          remote: {
            serverUrl: config.serverUrl,
            webUrl: config.webUrl,
            workspaceUrl: config.workspaceUrl,
            workspaceId: config.workspaceId,
            installationId: config.installationId,
          },
          repositoryId: config.repositoryId,
          sessions: { capture: config.sessionsCapture, ignoreCwds: config.sessionsIgnoreCwds },
          migrationWarnings: config.migrationWarnings,
        };
        if (options.json) console.log(JSON.stringify(output, null, 2));
        else {
          console.log(pc.bold("ClankerOverflow configuration"));
          console.log(`Path: ${pc.cyan(output.configPath)}`);
          console.log(`Persisted: ${output.persisted ? "yes" : "no (legacy/default fallback)"}`);
          console.log(`Mode: ${pc.cyan(output.mode)}`);
          console.log(`Local database: ${output.local.databasePath}`);
          console.log(`Remote API: ${output.remote.serverUrl}`);
          console.log(`Remote web: ${output.remote.webUrl}`);
          console.log(`Workspace URL: ${output.remote.workspaceUrl}`);
          console.log(`Workspace ID: ${output.remote.workspaceId || "(default)"}`);
          console.log(`Installation ID: ${output.remote.installationId || "(default)"}`);
          console.log(`Repository ID: ${output.repositoryId || "(workspace default)"}`);
          console.log(`Session capture: ${output.sessions.capture ? "on" : "off"}`);
        }
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error reading configuration:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  configCommand
    .command("path")
    .description("Print the persisted configuration path")
    .action(() => console.log(getConfigPath()));

  configCommand
    .command("set")
    .description("Set one persisted configuration value")
    .argument("<key>", "Configuration key")
    .argument("<value>", "Configuration value")
    .action(async (key, value) => {
      try {
        const configPath = await setConfigValue(key, value);
        console.log(pc.green(pc.bold("✔ Configuration updated")) + ` - ${pc.cyan(configPath)}`);
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error updating configuration:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  const local = program.command("local").description("Inspect and maintain local SQLite mode");

  local
    .command("status")
    .description("Show local SQLite keyword search status")
    .option("--db <path>", "Local SQLite database path")
    .option("--json", "Print machine-readable JSON")
    .action(async (options) => {
      try {
        const config = resolveCliConfig({
          ...process.env,
          CLANKER_MODE: "local",
          ...(options.db ? { CLANKER_LOCAL_DB: options.db } : {}),
        });
        const backend = new LocalBackend(config.localDbPath);
        const status = await backend.status();
        if (options.json) {
          console.log(
            JSON.stringify({ mode: "local", dbPath: config.localDbPath, status }, null, 2),
          );
          return;
        }
        console.log(formatLocalStatus(config.localDbPath, status));
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error reading local status:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  local
    .command("doctor")
    .description("Diagnose local SQLite keyword search setup")
    .option("--db <path>", "Local SQLite database path")
    .option("--json", "Print machine-readable JSON")
    .action(async (options) => {
      try {
        const config = resolveCliConfig({
          ...process.env,
          CLANKER_MODE: "local",
          ...(options.db ? { CLANKER_LOCAL_DB: options.db } : {}),
        });
        const backend = new LocalBackend(config.localDbPath);
        const status = await backend.status();
        const checks = [
          { name: "sqlite database", ok: true, detail: config.localDbPath },
          {
            name: "database integrity",
            ok: status.integrity,
            detail: status.integrity ? "ok" : "failed",
          },
          { name: "FTS5", ok: status.fts5, detail: status.fts5 ? "available" : "unavailable" },
        ];
        if (options.json) {
          console.log(
            JSON.stringify({ mode: "local", dbPath: config.localDbPath, checks, status }, null, 2),
          );
          return;
        }
        console.log(formatDoctor(checks));
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error running local doctor:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  program
    .command("migrate-solutions")
    .description(
      "Copy local solutions into knowledge as fix entries (repeatable; backs up the database first)",
    )
    .option("--db <path>", "Local SQLite database path")
    .action(async (options) => {
      try {
        const config = resolveCliConfig({
          ...process.env,
          ...(options.db ? { CLANKER_LOCAL_DB: options.db } : {}),
        });
        const result = await migrateSolutionsToKnowledge(config.localDbPath, {
          workspaceId: config.workspaceId || "local",
        });
        if (result.migrated === 0 && !result.backupPath) {
          console.log("Nothing to migrate: every solution already has a knowledge alias.");
          return;
        }
        console.log(
          [
            `Migrated ${result.migrated} solution(s) into knowledge as fix entries.`,
            result.backupPath
              ? `Backup written to ${result.backupPath}.`
              : "Backup already existed.",
          ].join(" "),
        );
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error migrating solutions:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exitCode = 1;
      }
    });

  program
    .command("doctor")
    .description(
      "Diagnose the memory system: backend, workspace, hooks, evidence, queue, migration",
    )
    .option("--db <path>", "Local SQLite database path")
    .option("--json", "Print machine-readable JSON")
    .action(async (options) => {
      try {
        const report = await gatherKnowledgeDoctor({
          ...(options.db ? { localDbPath: options.db } : {}),
        });
        if (options.json) {
          console.log(JSON.stringify(report, null, 2));
          return;
        }
        console.log(formatKnowledgeDoctor(report));
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error running doctor:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exitCode = 1;
      }
    });

  local
    .command("search")
    .description("Search the local SQLite solutions database")
    .argument("<query>", "The search query")
    .option("--db <path>", "Local SQLite database path")
    .option("-l, --limit <number>", "Number of results to return", "1")
    .option(
      "-m, --mode <mode>",
      "auto (exact keyword, then tiered keyword fallback) or keyword",
      "auto",
    )
    .action(async (query, options) => {
      try {
        parseSearchQuery(query);
        const limit = parseSearchLimit(options.limit);
        const mode = parseSearchMode(options.mode);
        const config = resolveCliConfig({
          ...process.env,
          CLANKER_MODE: "local",
          ...(options.db ? { CLANKER_LOCAL_DB: options.db } : {}),
        });
        const backend = new LocalBackend(config.localDbPath);
        await searchAndPrint(backend, {
          query,
          limit,
          mode,
          source: "local",
        });
      } catch (error: any) {
        if (error instanceof FtsQuerySyntaxError) {
          console.error(pc.red(pc.bold("✖ Invalid search syntax:")));
        } else {
          console.error(pc.red(pc.bold("✖ Error searching local solutions:")));
        }
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  program
    .command("setup")
    .description("Detect installed coding agents and configure ClankerOverflow")
    .option(
      "--agent <agents>",
      "Comma-separated agents to configure: codex,claude,opencode,pi,cursor",
    )
    .option("--api-key <key>", "API key for non-interactive setup")
    .option("--no-api-key", "Skip or remove stored MCP API keys")
    .option("--server-url <url>", "ClankerOverflow API server URL")
    .option("--mode <mode>", "Persisted backend mode: local or remote")
    .option("--local", "Configure MCP for private local SQLite mode")
    .option("--local-db <path>", "Local SQLite database path for --local setup")
    .option("--target <dirs>", "Comma-separated additional target directories for the skill")
    .option("--skill <skill>", "Skill for --target: mcp, cli, or both", "mcp")
    .option("--claude-plugin <identifier>", "Claude marketplace plugin identifier")
    .option("--session-capture", "Record Claude Code and Codex sessions locally")
    .option("--no-session-capture", "Do not record sessions")
    .option(
      "--dream",
      "Distill captured sessions into notes with your agent CLI (needs session capture)",
    )
    .option("--no-dream", "Do not dream")
    .option("--dry-run", "Show planned changes without modifying configuration")
    .option("--uninstall", "Remove ClankerOverflow integrations")
    .action(async (options) => {
      try {
        if (!options.uninstall) resolveCliConfig();
        const results = await setupAgents({
          agents: options.agent?.split(",").map((agent: string) => agent.trim()) as
            | Agent[]
            | undefined,
          apiKey: options.apiKey,
          noApiKey: options.apiKey === false,
          serverUrl: options.serverUrl,
          mode: options.mode,
          local: options.local,
          localDb: options.localDb,
          targets: options.target?.split(",").map((target: string) => target.trim()),
          skill: options.skill as SkillSelection,
          claudePlugin: options.claudePlugin,
          sessionCapture: options.sessionCapture,
          dream: options.dream,
          dryRun: options.dryRun,
          uninstall: options.uninstall,
        });
        const title = options.dryRun ? "Planned Setup Changes" : "ClankerOverflow Setup Results";
        console.log(`\n${pc.bold(pc.magenta(`=== ${title} ===`))}`);
        for (const result of results) {
          let statusIndicator = "";
          if (result.status === "configured") {
            statusIndicator = pc.green("✔ configured");
          } else if (result.status === "removed") {
            statusIndicator = pc.red("✘ removed");
          } else if (result.status === "skipped") {
            statusIndicator = pc.yellow("○ skipped");
          } else {
            statusIndicator = pc.red(pc.bold("▲ failed"));
          }
          console.log(
            `  ${pc.bold(result.agent.padEnd(15))} ${statusIndicator} - ${pc.dim(result.detail)}`,
          );
        }
        console.log();
        if (hasSetupFailures(results)) process.exit(1);
      } catch (error: any) {
        console.error("");
        console.error(pc.red(pc.bold("✖ Error installing ClankerOverflow:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  program
    .command("hook")
    .description(
      "Output or install ambient hooks that nudge the agent to search ClankerOverflow when a failure signal is detected.",
    )
    .argument(
      "[harness]",
      "Harness format: claude, codex, cursor, or json (raw plugin hooks.json). Defaults to 'json'.",
      "json",
    )
    .option("--install", "Merge hooks into the harness config file instead of printing to stdout.")
    .option("--dry-run", "Show what would change without modifying files")
    .action(async (harness, options) => {
      try {
        const hookScriptDir = path.resolve(
          path.dirname(fileURLToPath(import.meta.url)),
          "..",
          "hooks",
        );
        const postToolUseScript = path.join(hookScriptDir, "post-tool-use.mjs");
        const sessionStartScript = path.join(hookScriptDir, "session-start.mjs");

        const scripts: Array<[string, string]> = [
          ["post-tool-use.mjs", postToolUseScript],
          ["session-start.mjs", sessionStartScript],
        ];
        for (const [label, script] of scripts) {
          try {
            await fs.access(script);
          } catch {
            console.error(
              pc.red(pc.bold("✖ Error: ")) + pc.red(`Hook script ${label} not found at ${script}`),
            );
            process.exit(1);
          }
        }

        if (options.install) {
          const { installHooks } = await import("./hooks/install.js");
          const results = await installHooks(harness, {
            postToolUseScript,
            sessionStartScript,
            dryRun: Boolean(options.dryRun),
          });
          const title = options.dryRun ? "Planned Hook Changes" : "Hook Installation Results";
          console.log(`\n${pc.bold(pc.magenta(`=== ${title} ===`))}`);
          for (const result of results) {
            const indicator =
              result.status === "configured"
                ? pc.green("✔ configured")
                : result.status === "skipped"
                  ? pc.yellow("○ skipped")
                  : pc.red(pc.bold("▲ failed"));
            console.log(
              `  ${pc.bold(result.harness.padEnd(15))} ${indicator} - ${pc.dim(result.detail)}`,
            );
          }
          console.log();
          if (results.some((result) => result.status === "failed")) {
            process.exit(1);
          }
          return;
        }

        const { generateHookConfig } = await import("./hooks/install.js");
        const config = generateHookConfig(harness, { postToolUseScript, sessionStartScript });
        console.log(JSON.stringify(config, null, 2));
      } catch (error: any) {
        console.error(pc.red(pc.bold("✖ Error:")));
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  program
    .command("hook-event")
    .description("Process one normalized agent hook event through the local sidecar.")
    .requiredOption("--adapter <adapter>", "Hook adapter: codex, claude, pi, or cursor")
    .requiredOption(
      "--event <event>",
      "Hook event: UserPromptSubmit, PreToolUse, PostToolUse, Stop, or SessionEnd",
    )
    .action(async (options) => {
      // Dream runs set this so their own agent sessions never trigger hooks.
      if (process.env[HOOKS_DISABLED_ENV]) return;
      let payload = "";
      try {
        payload = await readHookStdin();
      } catch {
        // Some harnesses invoke an observe-only hook with an empty stdin.
      }

      // Keep the transcript store current. Detached, so the hook still returns at once.
      if (
        (options.event === "Stop" || options.event === "SessionEnd") &&
        (options.adapter === "claude" || options.adapter === "codex")
      ) {
        try {
          const hookConfig = resolveConfig();
          spawnCapture(hookConfig, { dream: hookConfig.dream.enabled });
        } catch {
          // A broken config must not trap the session.
        }
      }

      let backend: ReturnType<typeof createSolutionBackend> | undefined;
      try {
        backend = createSolutionBackend(resolveConfig());
      } catch {
        // A malformed or absent config must not trap the agent session. The
        // controller still records the episode and reports fail-open status.
      }

      try {
        const search = backend
          ? async (query: string, searchOptions: { limit: number; signal: AbortSignal }) => {
              if (searchOptions.signal.aborted) throw new Error("search aborted");
              const result = await searchWithAutoFallback(backend!, {
                query,
                limit: Math.min(3, searchOptions.limit),
                mode: "auto",
              });
              if (searchOptions.signal.aborted) throw new Error("search aborted");
              return result.results.slice(0, 3).map((item) => ({
                id: item.id,
                problem: item.problem,
                title: item.problem,
                tags: item.tags,
                score: item.score,
              }));
            }
          : undefined;
        const config = resolveCliConfig(process.env);
        const result = await runHookEvent({
          adapter: options.adapter as HookAdapter,
          event: options.event as HookEventName,
          payload,
          search,
          evidenceRefsForSession: (sessionId) =>
            recentEvidenceIdsForSession(config.localDbPath, sessionId),
          memoryContext: (cwd) =>
            readMemoryContext(process.env.HOME ?? homedir(), cwd, undefined, config.localDbPath),
        });
        // Feed the evidence ledger from tool completions so the checkpoint
        // can cite evidence refs. Best-effort: never trap the session.
        try {
          const toolPayload = payload as {
            session_id?: string;
            tool_name?: string;
            tool_input?: unknown;
            tool_response?: unknown;
          };
          if (options.event === "PostToolUse" && toolPayload.session_id) {
            const db = openLocalDb(config.localDbPath);
            try {
              new EvidenceLedger(db).record({
                adapter: String(options.adapter),
                sessionId: toolPayload.session_id,
                eventType: `tool:${toolPayload.tool_name ?? "unknown"}`,
                repositoryId: config.repositoryId || null,
                sourceRef: `tool:${toolPayload.tool_name ?? "unknown"}`,
                excerpt: JSON.stringify({
                  input: toolPayload.tool_input ?? null,
                  output: toolPayload.tool_response ?? null,
                }),
              });
            } finally {
              db.close();
            }
          }
        } catch {
          // Ledger feeding is advisory.
        }
        if (result.output) process.stdout.write(`${result.output}\n`);
      } catch {
        // Hooks are advisory. Never turn sidecar errors into a trapped session.
      } finally {
        try {
          await backend?.close();
        } catch {
          // Best-effort cleanup only.
        }
      }
    });

  registerMemoryCommands(program, { resolveConfig: () => resolveCliConfig() });

  return program;
}

const program = createProgram();
export { program };

if (process.env.NODE_ENV !== "test" && !process.env.VITEST) {
  program.parse();
}
