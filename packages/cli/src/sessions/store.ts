import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import Database from "better-sqlite3";

import type { Harness, ParseResult } from "./types";

export type SessionsDb = Database.Database;

export type SessionRow = {
  id: string;
  harness: Harness;
  native_id: string | null;
  cwd: string | null;
  repo: string | null;
  branch: string | null;
  title: string | null;
  started_at: string | null;
  updated_at: string | null;
};

/** Capture progress for one transcript file. `ignored` files are skipped until they are replaced. */
export type SourceRow = {
  path: string;
  inode: number;
  offset: number;
  lines: number;
  session_id: string | null;
  ignored: number;
};

/** sessions.db lives next to the existing local solutions DB. */
export function defaultSessionsDbPath(home: string) {
  return join(home, ".local", "share", "clankeroverflow", "sessions.db");
}

/** Open (creating if needed) the sessions database. Private to the current user. */
export function openSessionsDb(dbPath: string): SessionsDb {
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS session (
      id TEXT PRIMARY KEY,
      harness TEXT NOT NULL,
      native_id TEXT,
      cwd TEXT,
      repo TEXT,
      branch TEXT,
      title TEXT,
      started_at TEXT,
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS session_repo_idx ON session(repo);

    CREATE TABLE IF NOT EXISTS source (
      path TEXT PRIMARY KEY,
      inode INTEGER NOT NULL,
      offset INTEGER NOT NULL,
      lines INTEGER NOT NULL,
      session_id TEXT,
      ignored INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS message (
      id TEXT PRIMARY KEY,
      ingest_seq INTEGER NOT NULL UNIQUE,
      session_id TEXT NOT NULL REFERENCES session(id),
      ts TEXT,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      tool_name TEXT,
      text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS message_session_idx ON message(session_id, ingest_seq);

    CREATE VIRTUAL TABLE IF NOT EXISTS message_fts USING fts5(
      text,
      content='message',
      content_rowid='rowid'
    );
    CREATE TRIGGER IF NOT EXISTS message_ai AFTER INSERT ON message BEGIN
      INSERT INTO message_fts(rowid, text) VALUES (new.rowid, new.text);
    END;
  `);
  if (dbPath !== ":memory:") {
    chmodSync(dbPath, 0o600);
    for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
      if (existsSync(sidecar)) chmodSync(sidecar, 0o600);
    }
  }
  return db;
}

export function getSource(db: SessionsDb, path: string) {
  return db.prepare("SELECT * FROM source WHERE path = ?").get(path) as SourceRow | undefined;
}

export function getSession(db: SessionsDb, id: string) {
  return db.prepare("SELECT * FROM session WHERE id = ?").get(id) as SessionRow | undefined;
}

type SourceProgress = { path: string; inode: number; offset: number; lines: number };

function writeSource(
  db: SessionsDb,
  progress: SourceProgress,
  sessionId: string | null,
  ignored: boolean,
) {
  db.prepare(
    `INSERT INTO source (path, inode, offset, lines, session_id, ignored)
     VALUES (@path, @inode, @offset, @lines, @sessionId, @ignored)
     ON CONFLICT(path) DO UPDATE SET inode = excluded.inode, offset = excluded.offset,
       lines = excluded.lines, session_id = excluded.session_id, ignored = excluded.ignored`,
  ).run({
    path: progress.path,
    inode: progress.inode,
    offset: progress.offset,
    lines: progress.lines,
    sessionId,
    ignored: ignored ? 1 : 0,
  });
}

/** Record that a file belongs to an ignored cwd so later runs skip it. */
export function markIgnored(db: SessionsDb, progress: SourceProgress) {
  writeSource(db, progress, null, true);
}

const earliest = (...values: Array<string | null | undefined>) =>
  values.filter((v): v is string => Boolean(v)).sort()[0] ?? null;
const latest = (...values: Array<string | null | undefined>) =>
  values
    .filter((v): v is string => Boolean(v))
    .sort()
    .at(-1) ?? null;

function upsertSession(
  db: SessionsDb,
  id: string,
  harness: Harness,
  repo: string | null,
  result: ParseResult,
) {
  const { meta, messages } = result;
  const old = getSession(db, id);
  const messageTimes = messages.map((m) => m.ts);
  const updatedAt =
    latest(old?.updated_at, ...messageTimes) ??
    (messages.length > 0 ? new Date().toISOString() : null);
  db.prepare(
    `INSERT INTO session (id, harness, native_id, cwd, repo, branch, title, started_at, updated_at)
     VALUES (@id, @harness, @nativeId, @cwd, @repo, @branch, @title, @startedAt, @updatedAt)
     ON CONFLICT(id) DO UPDATE SET native_id = excluded.native_id, cwd = excluded.cwd,
       repo = excluded.repo, branch = excluded.branch, title = excluded.title,
       started_at = excluded.started_at, updated_at = excluded.updated_at`,
  ).run({
    id,
    harness,
    nativeId: meta.nativeId ?? old?.native_id ?? null,
    cwd: meta.cwd ?? old?.cwd ?? null,
    repo: repo ?? old?.repo ?? null,
    branch: meta.branch ?? old?.branch ?? null,
    title: meta.title ?? old?.title ?? null,
    startedAt: earliest(old?.started_at, meta.startedAt) ?? earliest(...messageTimes),
    updatedAt,
  });
}

function insertMessages(db: SessionsDb, sessionId: string, result: ParseResult) {
  let seq = (
    db.prepare("SELECT COALESCE(MAX(ingest_seq), 0) AS seq FROM message").get() as { seq: number }
  ).seq;
  const insert = db.prepare(
    `INSERT OR IGNORE INTO message (id, ingest_seq, session_id, ts, role, kind, tool_name, text)
     VALUES (@id, @seq, @sessionId, @ts, @role, @kind, @toolName, @text)`,
  );
  let added = 0;
  for (const m of result.messages) {
    // The sequence number is only consumed by rows that were actually inserted.
    const params = {
      id: m.id,
      seq: seq + 1,
      sessionId,
      ts: m.ts,
      role: m.role,
      kind: m.kind,
      toolName: m.toolName,
      text: m.text,
    };
    if (insert.run(params).changes === 1) {
      seq += 1;
      added += 1;
    }
  }
  return added;
}

export type IngestInput = SourceProgress & {
  harness: Harness;
  /** Git toplevel of the session cwd, or null when unknown. */
  repo: string | null;
  result: ParseResult;
};

/**
 * One transaction: merge session meta, insert new messages (ignoring known
 * ids; only new rows get an ingest_seq), and advance the source offset.
 * Returns the number of newly inserted messages.
 */
export function ingestParsed(db: SessionsDb, input: IngestInput): number {
  const run = db.transaction(() => {
    const { harness, path, result } = input;
    const nativeId = result.meta.nativeId;
    const sessionId = nativeId
      ? `${harness}:${nativeId}`
      : (getSource(db, path)?.session_id ?? `${harness}:${path}`);
    upsertSession(db, sessionId, harness, input.repo, result);
    const added = insertMessages(db, sessionId, result);
    writeSource(db, input, sessionId, false);
    return added;
  });
  return run.immediate();
}
