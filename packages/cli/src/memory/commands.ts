import { homedir } from "node:os";

import type { Command } from "commander";
import pc from "picocolors";

import { createKnowledgeBackend } from "../mcp/knowledge";
import type { ServerConfig } from "../mcp/config";
import { safeErrorMessage } from "../mcp/sanitize";
import { openExistingPersonalBackend, openPersonalBackend } from "./layers";
import { repoKey } from "../sessions/repo-key";
import { refreshTeamIndexSafely } from "./team-index";
import { promoteNotes, promotionBlocker } from "./promote";

type Deps = {
  resolveConfig: () => ServerConfig;
  /** Override for tests; defaults to $HOME. */
  home?: () => string;
};

/** Registers `clanker memory list|promote`. */
export function registerMemoryCommands(program: Command, deps: Deps) {
  const home = () => deps.home?.() ?? process.env.HOME ?? homedir();
  const memory = program.command("memory").description("Inspect and share personal memory notes");

  memory
    .command("list")
    .description("List team notes (default) or personal notes")
    .option("--personal", "List personal notes instead of team notes")
    .option("--repo", "Only notes for the current repository")
    .option("--limit <n>", "Maximum notes", "50")
    .action(async (options: { personal?: boolean; repo?: boolean; limit: string }) => {
      const config = deps.resolveConfig();
      const limit = Math.min(Math.max(Number.parseInt(options.limit, 10) || 50, 1), 500);
      // Personal notes are keyed by the local repo key, team notes by the configured id.
      const repoId = options.personal ? repoKey(process.cwd()) : config.repositoryId;
      const repositoryId = options.repo ? repoId || undefined : undefined;
      if (options.repo && !repositoryId) {
        console.error(pc.red("No repository detected for --repo."));
        process.exit(1);
      }
      try {
        const personal = options.personal ? openExistingPersonalBackend(home()) : undefined;
        const items = options.personal
          ? (personal?.list({ repositoryId, limit }) ?? [])
          : await listTeam(config, repositoryId, limit);
        personal?.close();
        if (!items.length) {
          console.log(options.personal ? "No personal notes." : "No team notes.");
          return;
        }
        for (const item of items) {
          const status = item.codeChanged ? `${item.status} (code changed)` : item.status;
          console.log(`${pc.cyan(item.id)}  ${item.kind}  ${status}  ${item.title}`);
        }
      } catch (error) {
        console.error(pc.red(safeErrorMessage(error)));
        process.exit(1);
      }
    });

  memory
    .command("index")
    .description("Rebuild the team index injected at session start, for the current repository")
    .action(() => {
      const config = deps.resolveConfig();
      const result = refreshTeamIndexSafely(config, home());
      if (!result) {
        console.error(
          pc.red("No team index written: not in a git repository, or no local knowledge database."),
        );
        process.exit(1);
      }
      console.log(`${result.entries} team note(s) -> ${result.path}`);
    });

  memory
    .command("promote")
    .description("Copy personal notes into the team workspace (explicit; idempotent)")
    .argument("<ids...>", "Personal note ids")
    .action(async (ids: string[]) => {
      const config = deps.resolveConfig();
      const blocker = promotionBlocker(config);
      if (blocker) {
        console.error(pc.red(blocker));
        process.exit(1);
      }
      const personal = openPersonalBackend(home());
      const team = createKnowledgeBackend(config, "remote");
      let failed = false;
      try {
        for (const outcome of await promoteNotes({
          personal,
          team,
          ids,
          repositoryId: config.repositoryId,
        })) {
          if (outcome.ok) {
            const note = outcome.queued
              ? "queued (offline)"
              : outcome.reused
                ? "already promoted"
                : "promoted";
            console.log(`${outcome.id} -> ${outcome.teamId}  ${note}`);
          } else {
            failed = true;
            console.error(pc.red(`${outcome.id}: ${outcome.error}`));
          }
        }
      } finally {
        personal.close();
        await team.close();
      }
      if (failed) process.exit(1);
    });
}

async function listTeam(config: ServerConfig, repositoryId: string | undefined, limit: number) {
  const team = createKnowledgeBackend(config);
  try {
    // Hosted search needs a query, so listing reads the synced local mirror.
    return team.list?.({ repositoryId, limit }) ?? [];
  } finally {
    await team.close();
  }
}
