import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

/**
 * Stable identity of the git repository containing `cwd`, shared by all of its
 * worktrees: the realpath'd common git dir, minus a trailing `/.git`. Null
 * outside a git repo. Used by both capture and search so the keys always match.
 */
export function repoKey(cwd: string): string | null {
  try {
    const out = execFileSync("git", ["-C", cwd, "rev-parse", "--git-common-dir"], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    })
      .toString()
      .trim();
    if (!out) return null;
    // The path is relative to `cwd` when git prints a relative one.
    const common = realpathSync(resolve(cwd, out));
    return basename(common) === ".git" ? dirname(common) : common;
  } catch {
    return null;
  }
}
