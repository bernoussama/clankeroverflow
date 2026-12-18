import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

/**
 * A file a memory depends on, as it was when the memory was saved. `root` is
 * the git toplevel (or the base directory outside git) and `path` is relative
 * to it. Anchors live only in the local store; they are never sent to the
 * hosted API because `root` is a machine path.
 */
export type CodeAnchor = { root: string; path: string; sha256: string };

/** Files one memory can be anchored to; more than this is not a focused fix. */
export const MAX_CODE_ANCHORS = 20;
/** Files larger than this are not hashed (and not anchored). */
const MAX_ANCHOR_BYTES = 5 * 1024 * 1024;

const toplevels = new Map<string, string | null>();

function gitToplevel(dir: string): string | null {
  if (toplevels.has(dir)) return toplevels.get(dir)!;
  let top: string | null = null;
  try {
    const out = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    })
      .toString()
      .trim();
    top = out ? realpathSync(out) : null;
  } catch {
    top = null;
  }
  toplevels.set(dir, top);
  return top;
}

type HashEntry = { mtimeMs: number; size: number; sha256: string };
const hashes = new Map<string, HashEntry>();

/** sha256 of a regular file, memoized on (mtime, size); null when missing, not a file, or too large. */
function hashFile(path: string): string | null {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_ANCHOR_BYTES) return null;
  const cached = hashes.get(path);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.sha256;
  let sha256: string;
  try {
    sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
  // Like git's racy-clean rule: a file modified within the mtime granularity
  // could change again without a visible mtime/size change, so do not cache it.
  if (Date.now() - stat.mtimeMs > 2000) hashes.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, sha256 });
  return sha256;
}

/**
 * Anchor `paths` (absolute, or relative to `base`) to their current content.
 * Paths that do not resolve to a readable regular file are skipped, so a fix
 * whose files are gone simply has no anchors. Deduplicated, capped at
 * MAX_CODE_ANCHORS.
 */
export function anchorFiles(paths: readonly string[], base: string): CodeAnchor[] {
  const out: CodeAnchor[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    if (out.length >= MAX_CODE_ANCHORS) break;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let file: string;
    try {
      file = realpathSync(isAbsolute(trimmed) ? trimmed : resolve(base, trimmed));
    } catch {
      continue;
    }
    if (seen.has(file)) continue;
    const sha256 = hashFile(file);
    if (sha256 === null) continue;
    seen.add(file);
    const root = gitToplevel(dirname(file)) ?? dirname(file);
    const path = relative(root, file);
    if (!path || path.startsWith(`..${sep}`) || isAbsolute(path)) continue;
    out.push({ root, path, sha256 });
  }
  return out;
}

/**
 * True when any anchored file has different content or was removed. An
 * anchor whose root directory no longer exists (a deleted worktree, another
 * machine) says nothing either way and is ignored.
 */
export function anchorsChanged(anchors: readonly CodeAnchor[]): boolean {
  return anchors.some((anchor) => {
    if (!existsSync(anchor.root)) return false;
    return hashFile(resolve(anchor.root, anchor.path)) !== anchor.sha256;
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
    );
  } catch {
    return [];
  }
}
