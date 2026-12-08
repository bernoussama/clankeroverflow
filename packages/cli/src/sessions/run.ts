import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

import { dreamWorkDir } from "../dream/paths.js";
import type { ServerConfig } from "../mcp/config.js";
import { capture, type CaptureResult } from "./capture.js";
import { parseClaude } from "./parse-claude.js";
import { parseCodex } from "./parse-codex.js";
import { repoKey } from "./repo-key.js";
import { openSessionsDb } from "./store.js";

type CaptureConfig = Pick<ServerConfig, "sessionsDbPath" | "sessionsIgnoreCwds">;

/** Transcript directories. Honors the harnesses' own relocation variables. */
export function transcriptRoots(
  env: NodeJS.ProcessEnv = process.env,
  home = env.HOME ?? homedir(),
) {
  return {
    claude: join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects"),
    codex: join(env.CODEX_HOME || join(home, ".codex"), "sessions"),
  };
}

/** One capture pass over the real transcript directories. Synchronous; run it off the hot path. */
export function runCapture(config: CaptureConfig, dbPath = config.sessionsDbPath): CaptureResult {
  const db = openSessionsDb(dbPath);
  try {
    return capture({
      db,
      parsers: { claude: parseClaude, codex: parseCodex },
      roots: transcriptRoots(),
      // Dream runs spawn an agent CLI here; never record those sessions.
      ignoreCwds: [...config.sessionsIgnoreCwds, dreamWorkDir(homedir())],
      lockPath: `${dbPath}.lock`,
    });
  } finally {
    db.close();
  }
}

/** Repo key of `cwd` (shared across worktrees), or null outside a git repo. Matches capture. */
export function currentRepo(cwd = process.cwd()): string | null {
  return repoKey(cwd);
}

type SpawnFn = typeof spawn;

/**
 * Start `clanker capture` as a detached child and return immediately, so a
 * hook or MCP startup never waits on it. The capture lock makes extra spawns
 * harmless. With `dream`, the child also runs `dream --if-due` after capturing.
 * No-op unless capture is enabled.
 */
export function spawnCapture(
  config: Pick<ServerConfig, "sessionsCapture">,
  deps: { spawn?: SpawnFn; execPath?: string; entry?: string; dream?: boolean } = {},
) {
  const entry = deps.entry ?? process.argv[1];
  if (!config.sessionsCapture || !entry) return false;
  const child = (deps.spawn ?? spawn)(
    deps.execPath ?? process.execPath,
    [entry, "capture", ...(deps.dream ? ["--dream-if-due"] : [])],
    {
      detached: true,
      stdio: "ignore",
    },
  );
  child.on("error", () => {
    // Capture is best-effort; the next trigger retries.
  });
  child.unref();
  return true;
}
