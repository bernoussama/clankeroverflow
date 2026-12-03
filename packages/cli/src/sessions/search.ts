import type { SessionRow, SessionsDb } from "./store";

export type SearchParams = {
  query: string;
  /** Current repo key (see repoKey). Ignored when `allRepos` is set. */
  repo: string | null;
  allRepos?: boolean;
  limit?: number;
};

export type SearchHit = {
  sessionId: string;
  title: string | null;
  date: string | null;
  repo: string | null;
  snippet: string;
  messageId: string;
};

const DEFAULT_SEARCH_LIMIT = 10;

/** Quote every term so user input can never be parsed as FTS5 syntax. Terms are ANDed. */
function toMatchQuery(query: string) {
  return query
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => `"${term.replaceAll('"', '""')}"`)
    .join(" ");
}

type HitRow = {
  id: string;
  session_id: string;
  title: string | null;
  date: string | null;
  repo: string | null;
  snippet: string;
};

/** bm25-ranked full-text search; returns the best matching message per session. */
export function searchSessions(db: SessionsDb, params: SearchParams): SearchHit[] {
  const match = toMatchQuery(params.query);
  const limit = params.limit ?? DEFAULT_SEARCH_LIMIT;
  if (!match || limit < 1) return [];
  // No repo and no explicit all-repos: never fall through to null-repo sessions.
  if (!params.allRepos && params.repo === null) return [];

  const rows = db
    .prepare(
      `SELECT m.id, m.session_id, s.title, COALESCE(m.ts, s.started_at) AS date, s.repo,
              snippet(message_fts, 0, '[', ']', '...', 24) AS snippet
       FROM message_fts
       JOIN message m ON m.rowid = message_fts.rowid
       JOIN session s ON s.id = m.session_id
       WHERE message_fts MATCH @match AND (@all = 1 OR s.repo IS @repo)
       ORDER BY bm25(message_fts)`,
    )
    .iterate({ match, all: params.allRepos ? 1 : 0, repo: params.repo }) as Iterable<HitRow>;

  const seen = new Set<string>();
  const hits: SearchHit[] = [];
  for (const row of rows) {
    if (seen.has(row.session_id)) continue;
    seen.add(row.session_id);
    hits.push({
      sessionId: row.session_id,
      title: row.title,
      date: row.date,
      repo: row.repo,
      snippet: row.snippet,
      messageId: row.id,
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

export type ReadParams = {
  id: string;
  repo: string | null;
  allRepos?: boolean;
  /** Message id to center the page on. */
  around?: string;
  /** Zero-based message index; negative counts from the end. */
  start?: number;
  limit?: number;
};

export type SessionMessage = {
  id: string;
  ts: string | null;
  role: string;
  kind: string;
  toolName: string | null;
  text: string;
};

export type SessionPage = {
  session: SessionRow;
  total: number;
  /** Index of `messages[0]` within the session. */
  start: number;
  messages: SessionMessage[];
};

const DEFAULT_READ_LIMIT = 20;
const MAX_READ_LIMIT = 200;

function pageStart(db: SessionsDb, p: ReadParams, total: number, limit: number) {
  if (p.around) {
    const pos = db
      .prepare(
        `SELECT COUNT(*) AS pos FROM message
         WHERE session_id = @id AND ingest_seq < (SELECT ingest_seq FROM message WHERE id = @around AND session_id = @id)`,
      )
      .get({ id: p.id, around: p.around }) as { pos: number };
    // COUNT is 0 for an unknown `around` id too, which opens at the start.
    return Math.max(0, pos.pos - Math.floor(limit / 2));
  }
  const start = p.start ?? 0;
  return start < 0 ? Math.max(0, total + start) : start;
}

/** Paged messages of one session in ingest order, or null if missing or out of repo scope. */
export function readSession(db: SessionsDb, params: ReadParams): SessionPage | null {
  const session = db.prepare("SELECT * FROM session WHERE id = ?").get(params.id) as
    | SessionRow
    | undefined;
  if (!session) return null;
  if (!params.allRepos && (params.repo === null || session.repo !== params.repo)) return null;

  const limit = Math.min(Math.max(params.limit ?? DEFAULT_READ_LIMIT, 1), MAX_READ_LIMIT);
  const total = (
    db.prepare("SELECT COUNT(*) AS n FROM message WHERE session_id = ?").get(params.id) as {
      n: number;
    }
  ).n;
  const start = pageStart(db, params, total, limit);
  const messages = db
    .prepare(
      `SELECT id, ts, role, kind, tool_name AS toolName, text FROM message
       WHERE session_id = ? ORDER BY ingest_seq LIMIT ? OFFSET ?`,
    )
    .all(params.id, limit, start) as SessionMessage[];
  return { session, total, start, messages };
}
