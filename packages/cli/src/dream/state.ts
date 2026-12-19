import type { SessionsDb } from "../sessions/store";

/** Transcript text per message is clipped so one huge paste cannot eat a batch. */
export const MESSAGE_CHAR_CAP = 2_000;
/** Target transcript size per model call. */
export const DEFAULT_BATCH_CHARS = 60_000;

export type DreamState = { lastIngestSeq: number; lastRunAt: string | null };

/** Per-repo watermark: the highest `message.ingest_seq` already dreamed. */
export function ensureDreamState(db: SessionsDb) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dream_state (
      repo TEXT PRIMARY KEY,
      last_ingest_seq INTEGER NOT NULL DEFAULT 0,
      last_run_at TEXT
    );
  `);
}

export function getDreamState(db: SessionsDb, repo: string): DreamState {
  const row = db
    .prepare("SELECT last_ingest_seq AS seq, last_run_at AS at FROM dream_state WHERE repo = ?")
    .get(repo) as { seq: number; at: string | null } | undefined;
  return { lastIngestSeq: row?.seq ?? 0, lastRunAt: row?.at ?? null };
}

/** Move the watermark forward (never back) and stamp the run time, in one statement. */
export function advanceWatermark(db: SessionsDb, repo: string, seq: number, now: Date) {
  db.prepare(
    `INSERT INTO dream_state (repo, last_ingest_seq, last_run_at) VALUES (@repo, @seq, @at)
     ON CONFLICT(repo) DO UPDATE SET
       last_ingest_seq = MAX(last_ingest_seq, excluded.last_ingest_seq),
       last_run_at = excluded.last_run_at`,
  ).run({ repo, seq, at: now.toISOString() });
}

/** Sessions run from the dream work dir are our own model calls; never dream about them. */
const NOT_IN_EXCLUDED_DIR = `(s.cwd IS NULL OR NOT (s.cwd = @excluded OR substr(s.cwd, 1, length(@excluded) + 1) = @excluded || '/'))`;

export type PendingRepo = { repo: string; newMessages: number; lastRunAt: string | null };

/** Repos with messages past their watermark. Messages with no repo are never dreamed. */
export function pendingRepos(db: SessionsDb, excludedDir: string): PendingRepo[] {
  const rows = db
    .prepare(
      `SELECT s.repo AS repo, COUNT(*) AS n
         FROM message m
         JOIN session s ON s.id = m.session_id
         LEFT JOIN dream_state d ON d.repo = s.repo
        WHERE s.repo IS NOT NULL AND m.ingest_seq > COALESCE(d.last_ingest_seq, 0)
          AND ${NOT_IN_EXCLUDED_DIR}
        GROUP BY s.repo
        ORDER BY MIN(m.ingest_seq)`,
    )
    .all({ excluded: excludedDir }) as Array<{ repo: string; n: number }>;
  return rows.map((row) => ({
    repo: row.repo,
    newMessages: row.n,
    lastRunAt: getDreamState(db, row.repo).lastRunAt,
  }));
}

export type BatchMessage = {
  /** Short id the model cites (`m1`, `m2`, ...); unique within the batch. */
  alias: string;
  id: string;
  sessionId: string;
  ingestSeq: number;
  ts: string | null;
  role: string;
  kind: string;
  toolName: string | null;
  text: string;
};

export type BatchSession = {
  id: string;
  harness: string;
  title: string | null;
  branch: string | null;
  startedAt: string | null;
  /** Session working directory; relative paths in its tool calls resolve against it. */
  cwd: string | null;
};

export type Batch = {
  repo: string;
  /** In ingest order. The batch is always a prefix of the repo's unprocessed stream. */
  messages: BatchMessage[];
  /** In order of first message. */
  sessions: BatchSession[];
  /** Highest ingest_seq in the batch: the new watermark once applied. */
  toSeq: number;
  chars: number;
};

/** Rendered size of one message, used for budgeting. Keep in step with prompt.ts. */
export function messageChars(m: Pick<BatchMessage, "text" | "toolName">) {
  return m.text.length + (m.toolName?.length ?? 0) + 24;
}

/**
 * The next batch for `repo` after `afterSeq`: oldest-first messages until the
 * char budget is reached (always at least one message). Per-message text is clipped.
 */
export function nextBatch(
  db: SessionsDb,
  repo: string,
  afterSeq: number,
  excludedDir: string,
  budgetChars = DEFAULT_BATCH_CHARS,
): Batch | null {
  const rows = db
    .prepare(
      `SELECT m.id, m.ingest_seq AS seq, m.session_id AS sessionId, m.ts, m.role, m.kind,
              m.tool_name AS toolName, m.text
         FROM message m
         JOIN session s ON s.id = m.session_id
        WHERE s.repo = @repo AND m.ingest_seq > @after AND ${NOT_IN_EXCLUDED_DIR}
        ORDER BY m.ingest_seq
        LIMIT 2000`,
    )
    .iterate({ repo, after: afterSeq, excluded: excludedDir }) as Iterable<{
    id: string;
    seq: number;
    sessionId: string;
    ts: string | null;
    role: string;
    kind: string;
    toolName: string | null;
    text: string;
  }>;

  const messages: BatchMessage[] = [];
  let chars = 0;
  for (const row of rows) {
    const text =
      row.text.length > MESSAGE_CHAR_CAP
        ? `${row.text.slice(0, MESSAGE_CHAR_CAP)} [clipped]`
        : row.text;
    const message: BatchMessage = {
      alias: `m${messages.length + 1}`,
      id: row.id,
      sessionId: row.sessionId,
      ingestSeq: row.seq,
      ts: row.ts,
      role: row.role,
      kind: row.kind,
      toolName: row.toolName,
      text,
    };
    const size = messageChars(message);
    if (messages.length > 0 && chars + size > budgetChars) break;
    messages.push(message);
    chars += size;
  }
  if (messages.length === 0) return null;

  const sessionRows = db.prepare("SELECT * FROM session WHERE id = ?");
  const sessions: BatchSession[] = [];
  for (const id of new Set(messages.map((m) => m.sessionId))) {
    const row = sessionRows.get(id) as
      | {
          harness: string;
          title: string | null;
          branch: string | null;
          started_at: string | null;
          cwd: string | null;
        }
      | undefined;
    sessions.push({
      id,
      harness: row?.harness ?? "unknown",
      title: row?.title ?? null,
      branch: row?.branch ?? null,
      startedAt: row?.started_at ?? null,
      cwd: row?.cwd ?? null,
    });
  }
  return { repo, messages, sessions, toSeq: messages[messages.length - 1]!.ingestSeq, chars };
}
