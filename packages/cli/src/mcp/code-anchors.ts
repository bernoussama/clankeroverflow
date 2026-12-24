import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { MAX_CODE_ANCHORS, parseCodeAnchors, type CodeAnchor } from "@clankeroverflow/memory-core";

import { repoKey } from "../sessions/repo-key";

export { MAX_CODE_ANCHORS, type CodeAnchor };
/** Stored or received anchors; malformed values mean none. */
export const parseAnchors = parseCodeAnchors;

/** Files larger than this are not hashed (and not anchored). */
const MAX_ANCHOR_BYTES = 5 * 1024 * 1024;
const MAX_CACHED_HASHES = 10_000;

function git(dir: string, args: string[]): string | null {
  try {
    return (
      execFileSync("git", ["-C", dir, ...args], {
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5000,
      })
        .toString()
        .trim() || null
    );
  } catch {
    return null;
  }
}

/** Hosts whose repository paths are case-insensitive, so case is folded there. */
const CASE_INSENSITIVE_HOSTS = new Set(["github.com", "gitlab.com", "bitbucket.org"]);
/** Ports dropped from the identity, per scheme: only the scheme's own default. */
const DEFAULT_PORT: Record<string, string> = {
  "ssh:": "22",
  "git+ssh:": "22",
  "ssh+git:": "22",
  "git:": "9418",
  "http:": "80",
  "https:": "443",
};

function identity(host: string, port: string, path: string): string | null {
  const h = host.toLowerCase();
  const p = path
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  if (!h || !p) return null;
  const id = `${h}${port ? `:${port}` : ""}/${CASE_INSENSITIVE_HOSTS.has(h) ? p.toLowerCase() : p}`;
  return /^[a-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~+-]+)+$/.test(id) ? id : null;
}

/**
 * Machine-independent identity of a git remote URL: `host[:port]/owner/repo`
 * without scheme, credentials, default port or `.git`, case-folded on hosts
 * known to be case-insensitive. Clones of the same repository on any machine
 * agree on it. Null for local paths (POSIX, Windows, file://).
 */
export function remoteIdentity(url: string): string | null {
  const trimmed = url.trim().replace(/\/+$/, "");
  if (/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\"))
    return null;
  if (/^file:/i.test(trimmed)) return null;
  // scp-like `[user@]host:path` (a one-letter "host" would be a Windows drive).
  const scp = /^(?:[^@/\s]+@)?([^:/\s]{2,}):(?!\/\/)(.+)$/.exec(trimmed);
  if (scp) return identity(scp[1]!, "", scp[2]!);
  try {
    const parsed = new URL(trimmed);
    const port = parsed.port === DEFAULT_PORT[parsed.protocol] ? "" : parsed.port;
    return identity(parsed.hostname, port, decodeURIComponent(parsed.pathname));
  } catch {
    return null;
  }
}

/**
 * Identity of a repository without a usable remote: a hash of this machine's
 * hostname and the repo key, so it matches every worktree here and no other
 * machine (two machines with the same path never collide).
 */
function localIdentity(root: string): string | null {
  const key = repoKey(root);
  if (!key) return null;
  return `local:${createHash("sha256").update(`${hostname()}\0${key}`).digest("hex").slice(0, 16)}`;
}

const checkouts = new Map<string, { root: string | null; repo: string | null }>();

/**
 * Git toplevel (realpath) of `dir` and its repository identity: the origin
 * remote's identity, else a machine-local one. Nulls outside git. Memoized
 * per directory for the life of the process.
 */
export function checkoutOf(dir: string) {
  const cached = checkouts.get(dir);
  if (cached) return cached;
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  let root: string | null = null;
  try {
    root = top ? realpathSync(top) : null;
  } catch {
    root = null;
  }
  let repo: string | null = null;
  if (root) {
    const origin = git(root, ["config", "--get", "remote.origin.url"]);
    repo = (origin && remoteIdentity(origin)) || localIdentity(root);
  }
  const entry = { root, repo };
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
    hashes.set(path, {
      ino: stat.ino,
      ctimeMs: stat.ctimeMs,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      sha256,
    });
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
 * Only files inside the git checkout containing `base` are anchored, by their
 * repo-relative path (only parent directories are resolved, so retargeting a
 * symlinked file counts as a change; a symlink must stay inside the checkout).
 * Paths that are not a readable regular file are skipped. Deduplicated,
 * capped at MAX_CODE_ANCHORS.
 */
export function anchorFiles(paths: readonly string[], base: string): CodeAnchor[] {
  const { root, repo } = checkoutOf(base);
  if (!root || !repo) return [];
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
    // Stored with "/" so the same anchor matches on every platform.
    const path = relative(root, file).split(sep).join("/");
    if (!containedFile(root, path) || out.some((a) => a.path === path)) continue;
    const sha256 = hashFile(file);
    if (sha256 === null) continue;
    out.push({ repo, path, sha256 });
  }
  return out;
}

/**
 * True when any anchor of the repository `cwd` is in has different content
 * in `cwd`'s checkout, or is missing there. Anchors work across machines and
 * worktrees because they name the repository, not a directory. Anchors of
 * other repositories cannot be checked here and are ignored.
 */
export function anchorsChanged(anchors: readonly CodeAnchor[], cwd = process.cwd()): boolean {
  if (anchors.length === 0) return false;
  const { root, repo } = checkoutOf(cwd);
  if (!root || !repo || !existsSync(root)) return false;
  return anchors.some((anchor) => {
    if (anchor.repo !== repo) return false;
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
    .map((item, index) => ({
      item,
      at: index + (item.codeChanged ? CODE_CHANGED_RANK_PENALTY : 0),
    }))
    .sort((a, b) => a.at - b.at || Number(!!a.item.codeChanged) - Number(!!b.item.codeChanged))
    .map((entry) => entry.item);
}
