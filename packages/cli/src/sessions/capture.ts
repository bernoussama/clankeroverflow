import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join, relative, isAbsolute } from "node:path";

import { repoKey } from "./repo-key";
import { getSession, getSource, ingestParsed, markIgnored, type SessionsDb } from "./store";
import type { Harness, LineParser } from "./types";

export type CaptureOptions = {
  db: SessionsDb;
  parsers: Record<Harness, LineParser>;
  /**
   * Directory per harness. Claude: `<root>/<project>/*.jsonl` (top level only,
   * so subagent dirs are skipped). Codex: every `*.jsonl` under `<root>`.
   */
  roots: Partial<Record<Harness, string>>;
  /** Sessions whose cwd is at or under one of these paths are never stored. */
  ignoreCwds: string[];
  lockPath: string;
  /** A lock older than this is considered abandoned. Default 10 minutes. */
  staleLockMs?: number;
};

export type CaptureResult = {
  /** Transcript files scanned. */
  files: number;
  newMessages: number;
  ms: number;
  /** True when another capture held the lock and nothing was done. */
  locked: boolean;
};

const DEFAULT_STALE_LOCK_MS = 10 * 60 * 1000;

export function acquireLock(lockPath: string, staleMs: number) {
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs <= staleMs) return false;
        unlinkSync(lockPath);
      } catch {
        // Lock vanished between checks; retry.
      }
    }
  }
  return false;
}

/** Remove the lock only if it still holds our PID (it may have been reclaimed as stale). */
export function releaseLock(lockPath: string) {
  try {
    if (readFileSync(lockPath, "utf8") === String(process.pid)) rmSync(lockPath, { force: true });
  } catch {
    // Already gone.
  }
}

/** Bump the lock mtime so a long run is not mistaken for an abandoned one. */
export function refreshLock(lockPath: string) {
  try {
    const now = new Date();
    utimesSync(lockPath, now, now);
  } catch {
    // Lock removed by someone else; the run finishes best-effort.
  }
}

function jsonlIn(dir: string) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".jsonl"))
    .map((e) => join(dir, e.name));
}

function walkJsonl(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? walkJsonl(join(dir, e.name))
      : e.name.endsWith(".jsonl")
        ? [join(dir, e.name)]
        : [],
  );
}

function listFiles(harness: Harness, root: string) {
  if (!existsSync(root)) return [];
  if (harness === "codex") return walkJsonl(root);
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .flatMap((e) => jsonlIn(join(root, e.name)));
}

function readRange(path: string, start: number, end: number) {
  const buf = Buffer.alloc(end - start);
  const fd = openSync(path, "r");
  try {
    const n = readSync(fd, buf, 0, buf.length, start);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

function isUnder(cwd: string, ignored: string) {
  const rel = relative(ignored, cwd);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function makeRepoResolver() {
  const cache = new Map<string, string | null>();
  return (cwd: string) => {
    if (cache.has(cwd)) return cache.get(cwd) ?? null;
    const repo = existsSync(cwd) ? repoKey(cwd) : null;
    cache.set(cwd, repo);
    return repo;
  };
}

type Ctx = CaptureOptions & { repoOf: (cwd: string) => string | null };

/** Read new complete lines of one file and store them. Returns new message count. */
function captureFile(ctx: Ctx, harness: Harness, path: string) {
  const { db } = ctx;
  const st = statSync(path);
  const src = getSource(db, path);
  // New file, replaced file (inode), or truncated file: start over. Message
  // inserts ignore known ids, so a re-read never duplicates.
  const reset = !src || src.inode !== st.ino || st.size < src.offset;
  const offset = reset ? 0 : src.offset;
  const priorLines = reset ? 0 : src.lines;
  if (!reset && (src.ignored || st.size === offset)) return 0;

  const buf = readRange(path, offset, st.size);
  // Keep a partial trailing line (and any half multi-byte char in it) for next time.
  const end = buf.lastIndexOf(0x0a) + 1;
  if (end === 0) return 0;
  const lines = buf.subarray(0, end).toString("utf8").split("\n");
  lines.pop();
  const cleaned = lines.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));

  const result = ctx.parsers[harness]({
    fileId: path,
    firstLineNumber: priorLines + 1,
    lines: cleaned,
  });
  const progress = {
    path,
    inode: st.ino,
    offset: offset + end,
    lines: priorLines + cleaned.length,
  };
  const knownCwd = src?.session_id ? getSession(db, src.session_id)?.cwd : null;
  const cwd = result.meta.cwd ?? knownCwd ?? null;
  if (cwd && ctx.ignoreCwds.some((ignored) => isUnder(cwd, ignored))) {
    markIgnored(db, progress);
    return 0;
  }
  const repo = result.meta.cwd ? ctx.repoOf(result.meta.cwd) : null;
  return ingestParsed(db, { ...progress, harness, repo, result });
}

/**
 * Scan transcript directories and store any new complete lines. Safe to run
 * concurrently: a second caller returns immediately with `locked: true`.
 */
export function capture(options: CaptureOptions): CaptureResult {
  const started = Date.now();
  const empty = { files: 0, newMessages: 0, ms: 0, locked: false };
  if (!acquireLock(options.lockPath, options.staleLockMs ?? DEFAULT_STALE_LOCK_MS)) {
    return { ...empty, locked: true };
  }
  try {
    const ctx: Ctx = { ...options, repoOf: makeRepoResolver() };
    let files = 0;
    let newMessages = 0;
    for (const harness of Object.keys(options.roots) as Harness[]) {
      const root = options.roots[harness];
      if (!root) continue;
      for (const path of listFiles(harness, root)) {
        try {
          newMessages += captureFile(ctx, harness, path);
          files += 1;
          refreshLock(options.lockPath);
        } catch (error) {
          // A file deleted mid-scan is fine; anything else is a real failure.
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    }
    return { files, newMessages, ms: Date.now() - started, locked: false };
  } finally {
    releaseLock(options.lockPath);
  }
}
