import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { repoKey } from "../sessions/repo-key";

/**
 * A file a memory depends on, as it was when the memory was saved. `root` is
 * the git toplevel of the checkout it was saved in, `path` is relative to it,
 * and `repo` is the repository identity shared by all of its worktrees
 * (sessions repoKey). Anchors live only in the local store; they are never
 * sent to the hosted API because they hold machine paths.
 */
export type CodeAnchor = { repo: string | null; root: string; path: string; sha256: string };

/** Files one memory can be anchored to; more than this is not a focused fix. */
export const MAX_CODE_ANCHORS = 20;
/** Files larger than this are not hashed (and not anchored). */
const MAX_ANCHOR_BYTES = 5 * 1024 * 1024;
const MAX_CACHED_HASHES = 10_000;

const checkouts = new Map<string, { root: string | null; repo: string | null }>();

/** Git toplevel (realpath) and repository identity of `dir`; nulls outside git. Memoized. */
function checkoutOf(dir: string) {
  const cached = checkouts.get(dir);
  if (cached) return cached;
  let root: string | null = null;
  try {
    const out = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    })
      .toString()
      .trim();
    root = out ? realpathSync(out) : null;
  } catch {
    root = null;
  }
  const entry = { root, repo: root ? repoKey(root) : null };
  checkouts.set(dir, entry);
  return entry;
}

type HashEntry = { ino: number; ctimeMs: number; mtimeMs: number; size: number; sha256: string };
const hashes = new Map<string, HashEntry>();

/**
 * sha256 of a regular file (symlinks followed); null when missing, not a file,
 * or too large. Memoized on inode, ctime, mtime and size: ctime moves on any
 * write, even one that restores an old mtime.
 */
function hashFile(path: string): string | null {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_ANCHOR_BYTES) return null;
  const cached = hashes.get(path);
  if (
    cached &&
    cached.ino === stat.ino &&
    cached.ctimeMs === stat.ctimeMs &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size
  )
    return cached.sha256;
  let sha256: string;
  try {
    sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
  // Like git's racy-clean rule: a file written within the timestamp
  // granularity could change again invisibly, so do not cache it yet.
  if (Date.now() - Math.max(stat.ctimeMs, stat.mtimeMs) > 2000) {
    if (hashes.size >= MAX_CACHED_HASHES) hashes.clear();
    hashes.set(path, { ino: stat.ino, ctimeMs: stat.ctimeMs, mtimeMs: stat.mtimeMs, size: stat.size, sha256 });
  }
  return sha256;
}

const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/** `root/path` when it (after following symlinks) is a file inside `root`, else null. */
function containedFile(root: string, path: string): string | null {
  const file = resolve(root, path);
  try {
    return inside(root, realpathSync(file)) ? file : null;
  } catch {
    return null;
  }
}

/**
 * Anchor `paths` (absolute, or relative to `base`) to their current content.
 * Only files inside the git checkout containing `base` are anchored; outside
 * git nothing is. The path is kept as written (only parent directories are
 * resolved), so retargeting a symlinked file counts as a change. Paths that
 * are not a readable regular file are skipped. Deduplicated, capped at
 * MAX_CODE_ANCHORS.
 */
export function anchorFiles(paths: readonly string[], base: string): CodeAnchor[] {
  const { root, repo } = checkoutOf(base);
  if (!root) return [];
  const out: CodeAnchor[] = [];
  for (const raw of paths) {
    if (out.length >= MAX_CODE_ANCHORS) break;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const logical = resolve(base, trimmed);
    let file: string;
    try {
      file = join(realpathSync(dirname(logical)), basename(logical));
    } catch {
      continue;
    }
    if (!inside(root, file)) continue;
    const path = relative(root, file);
    // A symlink may keep its in-repo path but must not point outside the checkout.
    if (!containedFile(root, path) || out.some((a) => a.path === path)) continue;
    const sha256 = hashFile(file);
    if (sha256 === null) continue;
    out.push({ repo, root, path, sha256 });
  }
  return out;
}

/**
 * True when any anchored file has different content or was removed. Anchors
 * of the repository `cwd` is in are checked in `cwd`'s own checkout (any
 * worktree), others in the checkout they were saved in. An anchor whose
 * checkout no longer exists says nothing either way and is ignored.
 */
export function anchorsChanged(anchors: readonly CodeAnchor[], cwd = process.cwd()): boolean {
  if (anchors.length === 0) return false;
  const here = checkoutOf(cwd);
  return anchors.some((anchor) => {
    const root = here.root && anchor.repo && anchor.repo === here.repo ? here.root : anchor.root;
    if (!existsSync(root)) return false;
    const file = containedFile(root, anchor.path);
    return file === null || hashFile(file) !== anchor.sha256;
  });
}

/**
 * Rank positions a note loses once its anchored code changed. A penalty, not
 * removal: a file edit does not prove the fix wrong, and in an active repo
 * most anchored files change within weeks (eval:code-staleness), so dropping
 * them would empty the memory. A strong changed hit still beats weak fresh ones.
 */
export const CODE_CHANGED_RANK_PENALTY = 3;

/** Re-rank `items` (best first) with the code-changed penalty; stable, fresh first on ties. */
export function demoteChanged<T extends { codeChanged?: boolean }>(items: readonly T[]): T[] {
  return items
    .map((item, index) => ({ item, at: index + (item.codeChanged ? CODE_CHANGED_RANK_PENALTY : 0) }))
    .sort((a, b) => a.at - b.at || Number(!!a.item.codeChanged) - Number(!!b.item.codeChanged))
    .map((entry) => entry.item);
}

/** Parse the stored JSON column; malformed or legacy values mean no anchors. */
export function parseAnchors(raw: unknown): CodeAnchor[] {
  if (typeof raw !== "string" || raw === "" || raw === "[]") return [];
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return [];
    return value.filter(
      (a): a is CodeAnchor =>
        !!a &&
        typeof a === "object" &&
        typeof (a as CodeAnchor).root === "string" &&
        typeof (a as CodeAnchor).path === "string" &&
        typeof (a as CodeAnchor).sha256 === "string",
    ).map((a) => ({ ...a, repo: typeof a.repo === "string" ? a.repo : null }));
  } catch {
    return [];
  }
}
