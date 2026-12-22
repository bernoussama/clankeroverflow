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
        maxBuffer: 64 * 1024 * 1024,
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

/** SSH-over-HTTPS endpoints that serve the same repositories as the main host. */
const ALTERNATE_SSH_HOSTS: Record<string, string> = {
  "ssh.github.com": "github.com",
  "altssh.gitlab.com": "gitlab.com",
  "altssh.bitbucket.org": "bitbucket.org",
};

function identity(host: string, givenPort: string, path: string): string | null {
  const main = ALTERNATE_SSH_HOSTS[host.toLowerCase()];
  const h = main ?? host.toLowerCase();
  const port = main ? "" : givenPort;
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

/**
 * `url` with an SSH host alias from this machine's ssh config
 * (`git@github-work:acme/app`) replaced by the real host. The alias means
 * nothing elsewhere. Only dotless hosts can be aliases worth asking about;
 * `ssh -G` only prints configuration, it does not connect.
 */
function resolveSshAlias(url: string): string {
  const match = /^((?:ssh:\/\/)?(?:[^@/\s]+@)?)([A-Za-z0-9][\w-]+)([:/].*)$/.exec(url);
  if (!match || (!url.startsWith("ssh://") && !match[3]!.startsWith(":"))) return url;
  if (match[3]!.startsWith("://")) return url;
  try {
    const config = execFileSync("ssh", ["-G", match[2]!], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).toString();
    const host = /^hostname (\S+)$/m.exec(config)?.[1];
    return host ? `${match[1]}${host}${match[3]}` : url;
  } catch {
    return url;
  }
}

/**
 * Identities of every remote of the checkout, origin first. Each remote counts
 * as configured and as git rewrites it (`url.<base>.insteadOf`), since either
 * form may be the one other machines see.
 */
function remoteIdentities(root: string): string[] {
  const configured = git(root, ["config", "--get-regexp", "^remote\\..*\\.url$"]);
  if (!configured) return [];
  const remotes: { name: string; url: string }[] = [];
  for (const line of configured.split("\n")) {
    const match = /^remote\.(.+)\.url (.+)$/.exec(line);
    if (match) remotes.push({ name: match[1]!, url: match[2]! });
  }
  for (const line of (git(root, ["remote", "-v"]) ?? "").split("\n")) {
    const match = /^(\S+)\t(.+) \(fetch\)/.exec(line);
    if (match) remotes.push({ name: match[1]!, url: match[2]! });
  }
  const ids = remotes
    .sort((a, b) => Number(b.name === "origin") - Number(a.name === "origin"))
    .flatMap(({ name, url }) =>
      [resolveSshAlias(url), url].flatMap((form) => {
        const id = remoteIdentity(form);
        return id ? [{ origin: name === "origin", id }] : [];
      }),
    )
    // A dotless host (`gh:acme/app`) is likely a local shorthand: prefer a real one.
    .sort(
      (a, b) =>
        Number(b.origin) - Number(a.origin) ||
        Number(/^[^/]*\./.test(b.id)) - Number(/^[^/]*\./.test(a.id)),
    );
  return [...new Set(ids.map((entry) => entry.id))];
}

type Checkout = { root: string | null; repo: string | null; repos: ReadonlySet<string> };
const checkouts = new Map<string, Checkout>();

/**
 * Git toplevel (realpath) of `dir`, the identity new anchors are saved under
 * (`repo`: origin's, else another remote's, else a machine-local one), and
 * every identity this checkout answers to (`repos`), so a fork with an
 * `upstream` remote matches notes saved in upstream. Nulls outside git.
 * Memoized per directory for the life of the process.
 */
export function checkoutOf(dir: string): Checkout {
  const cached = checkouts.get(dir);
  if (cached) return cached;
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  let root: string | null = null;
  try {
    root = top ? realpathSync(top) : null;
  } catch {
    root = null;
  }
  // The local identity stays valid after a remote is added.
  const local = root ? localIdentity(root) : null;
  const ids = root ? [...remoteIdentities(root), ...(local ? [local] : [])] : [];
  const entry = { root, repo: ids[0] ?? null, repos: new Set(ids) };
  checkouts.set(dir, entry);
  return entry;
}

type FileContent = {
  sha256: string;
  /** Git blob ids this content can have: as is, and with CRLF line endings stored as LF. */
  blobs: string[];
};
type HashEntry = { ino: number; ctimeMs: number; mtimeMs: number; size: number } & FileContent;
const hashes = new Map<string, HashEntry>();

const blobId = (content: Buffer) =>
  createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");

/**
 * Hashes of a regular file (symlinks followed); null when missing, not a file,
 * or too large. Memoized on inode, ctime, mtime and size: ctime moves on any
 * write, even one that restores an old mtime.
 */
function hashFile(path: string): FileContent | null {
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
    return cached;
  let content: FileContent;
  try {
    const bytes = readFileSync(path);
    const blobs = [blobId(bytes)];
    if (bytes.includes("\r\n"))
      blobs.push(blobId(Buffer.from(bytes.toString("latin1").replaceAll("\r\n", "\n"), "latin1")));
    content = { sha256: createHash("sha256").update(bytes).digest("hex"), blobs };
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
      ...content,
    });
  }
  return content;
}

/** Same bytes, or the same file as git stores it (another line-ending setting). */
function hasContent(file: string, anchor: CodeAnchor): boolean {
  const content = hashFile(file);
  if (!content) return false;
  return (
    content.sha256 === anchor.sha256 || (!!anchor.blob && content.blobs.includes(anchor.blob))
  );
}

const EMPTY_BLOB = blobId(Buffer.alloc(0));
const trackedBlobs = new Map<string, { stamp: string; paths: Map<string, string[]> }>();

/** Tracked paths by blob id; re-read only when git's index file changed. */
function trackedPaths(root: string, blob: string): string[] {
  const index = git(root, ["rev-parse", "--git-path", "index"]);
  if (!index) return [];
  let stamp: string;
  try {
    const stat = statSync(resolve(root, index));
    stamp = `${stat.ino}:${stat.ctimeMs}:${stat.size}`;
  } catch {
    return [];
  }
  let entry = trackedBlobs.get(root);
  if (entry?.stamp !== stamp) {
    const paths = new Map<string, string[]>();
    for (const line of (git(root, ["ls-files", "-s", "-z"]) ?? "").split("\0")) {
      const match = /^100\d{3} ([0-9a-f]{40}) 0\t([\s\S]+)$/.exec(line);
      if (match) paths.set(match[1]!, [...(paths.get(match[1]!) ?? []), match[2]!]);
    }
    entry = { stamp, paths };
    trackedBlobs.set(root, entry);
  }
  return entry.paths.get(blob) ?? [];
}

/** The anchored file is gone from its path, but the same content is tracked elsewhere. */
function wasMoved(root: string, anchor: CodeAnchor): boolean {
  if (!anchor.blob || anchor.blob === EMPTY_BLOB) return false;
  return trackedPaths(root, anchor.blob).some((path) => {
    const file = containedFile(root, path);
    return file !== null && hasContent(file, anchor);
  });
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
    const content = hashFile(file);
    if (content === null) continue;
    out.push({ repo, path, sha256: content.sha256 });
  }
  // Git's own id, so the checkout's line-ending and other filters are applied.
  const blobs = out.length
    ? git(root, ["hash-object", "--", ...out.map((a) => a.path)])?.split("\n")
    : undefined;
  if (blobs?.length !== out.length || !blobs.every((blob) => /^[0-9a-f]{40}$/.test(blob)))
    return out;
  return out.map((anchor, i) => ({ ...anchor, blob: blobs[i]! }));
}

/**
 * True when any anchor of the repository `cwd` is in has different content
 * in `cwd`'s checkout, or is gone from it. A file that only moved, or was
 * checked out with other line endings, did not change. Anchors work across
 * machines and worktrees because they name the repository, not a directory.
 * Anchors of other repositories cannot be checked here and are ignored.
 */
export function anchorsChanged(anchors: readonly CodeAnchor[], cwd = process.cwd()): boolean {
  if (anchors.length === 0) return false;
  const { root, repos } = checkoutOf(cwd);
  if (!root || !existsSync(root)) return false;
  return anchors.some((anchor) => {
    if (!repos.has(anchor.repo)) return false;
    const file = containedFile(root, anchor.path);
    if (file) return !hasContent(file, anchor);
    return existsSync(join(root, anchor.path)) || !wasMoved(root, anchor);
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
