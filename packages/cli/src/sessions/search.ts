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

const queryTerms = (query: string) => [...new Set(query.split(/\s+/).filter(Boolean))];

/**
 * Quote every term so user input can never be parsed as FTS5 syntax. Terms are
 * ORed; `rankByCoverage` is what makes messages with all terms come first.
 */
const toMatchQuery = (terms: string[]) =>
  terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" OR ");

/**
 * ORDER BY clause (on message alias `m`) ranking messages that contain more of
 * the terms first, then by bm25. This is "AND first, then partial matches"
 * in one query. Coverage is a case-insensitive substring test, so it also
 * counts terms the tokenizer would split; it only affects order, not matching.
 */
function rankByCoverage(terms: string[]) {
  const coverage = terms.map((_, i) => `(instr(lower(m.text), @t${i}) > 0)`).join(" + ");
  const params = Object.fromEntries(terms.map((term, i) => [`t${i}`, term.toLowerCase()]));
  return { orderBy: `ORDER BY (${coverage}) DESC, bm25(message_fts)`, params };
}

type HitRow = {
  id: string;
  session_id: string;
  title: string | null;
  date: string | null;
  repo: string | null;
  snippet: string;
};

/**
 * Full-text search; returns the best matching message per session. Messages
 * containing every query term rank first, then partial matches (so a query
 * with one stray word still finds the session), each group by bm25.
 */
export function searchSessions(db: SessionsDb, params: SearchParams): SearchHit[] {
  const terms = queryTerms(params.query);
  const match = toMatchQuery(terms);
  const limit = params.limit ?? DEFAULT_SEARCH_LIMIT;
  if (!match || limit < 1) return [];
  // No repo and no explicit all-repos: never fall through to null-repo sessions.
  if (!params.allRepos && params.repo === null) return [];

  const { orderBy, params: termParams } = rankByCoverage(terms);
  const rows = db
    .prepare(
      `SELECT m.id, m.session_id, s.title, COALESCE(m.ts, s.started_at) AS date, s.repo,
              snippet(message_fts, 0, '[', ']', '...', 24) AS snippet
       FROM message_fts
       JOIN message m ON m.rowid = message_fts.rowid
       JOIN session s ON s.id = m.session_id
       WHERE message_fts MATCH @match AND (@all = 1 OR s.repo IS @repo)
       ${orderBy}`,
    )
    .iterate({ ...termParams, match, all: params.allRepos ? 1 : 0, repo: params.repo }) as Iterable<HitRow>;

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
  /**
   * Return the best-matching messages of this session for these words (best
   * first, each with its neighbours) instead of a positional page.
   */
  query?: string;
  /** Zero-based message index; negative counts from the end. */
  start?: number;
  limit?: number;
};

export type SessionMessage = {
  id: string;
  /** Zero-based position within the session. */
  index: number;
  ts: string | null;
  role: string;
  kind: string;
  toolName: string | null;
  text: string;
};

export type SessionPage = {
  session: SessionRow;
  total: number;
  /** Index of `messages[0]` within the session; messages are contiguous unless `query` was used. */
  start: number;
  messages: SessionMessage[];
};

const DEFAULT_READ_LIMIT = 20;
const MAX_READ_LIMIT = 200;
const QUERY_MATCHES = 5;
const QUERY_CONTEXT = 1;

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

const MESSAGE_COLUMNS = `id, ROW_NUMBER() OVER (ORDER BY ingest_seq) - 1 AS "index", ts, role, kind, tool_name AS toolName, text`;

function matchingMessages(db: SessionsDb, sessionId: string, query: string): SessionMessage[] {
  const terms = queryTerms(query);
  if (!terms.length) return [];
  const { orderBy, params } = rankByCoverage(terms);
  const matched = db
    .prepare(
      `SELECT m.id FROM message_fts JOIN message m ON m.rowid = message_fts.rowid
       WHERE message_fts MATCH @match AND m.session_id = @sessionId ${orderBy} LIMIT ${QUERY_MATCHES}`,
    )
    .all({ ...params, match: toMatchQuery(terms), sessionId }) as { id: string }[];
  const all = db
    .prepare(`SELECT ${MESSAGE_COLUMNS} FROM message WHERE session_id = ? ORDER BY ingest_seq`)
    .all(sessionId) as SessionMessage[];
  const picked = new Set<number>();
  const out: SessionMessage[] = [];
  const add = (i: number) => {
    const message = all[i];
    if (message && !picked.has(i)) {
      picked.add(i);
      out.push(message);
    }
  };
  for (const { id } of matched) {
    const at = all.findIndex((m) => m.id === id);
    for (let i = at - QUERY_CONTEXT; i <= at + QUERY_CONTEXT; i++) add(i);
  }
  return out;
}

/** Paged messages of one session in ingest order, or null if missing or out of repo scope. */
export function readSession(db: SessionsDb, params: ReadParams): SessionPage | null {
  const session = db.prepare("SELECT * FROM session WHERE id = ?").get(params.id) as
    | SessionRow
    | undefined;
  if (!session) return null;
  if (!params.allRepos && (params.repo === null || session.repo !== params.repo)) return null;

  const total = (
    db.prepare("SELECT COUNT(*) AS n FROM message WHERE session_id = ?").get(params.id) as {
      n: number;
    }
  ).n;
  if (params.query) {
    const messages = matchingMessages(db, params.id, params.query);
    return { session, total, start: messages[0]?.index ?? 0, messages };
  }
  const limit = Math.min(Math.max(params.limit ?? DEFAULT_READ_LIMIT, 1), MAX_READ_LIMIT);
  const start = pageStart(db, params, total, limit);
  const messages = db
    .prepare(
      `SELECT id, ts, role, kind, tool_name AS toolName, text FROM message
       WHERE session_id = ? ORDER BY ingest_seq LIMIT ? OFFSET ?`,
    )
    .all(params.id, limit, start)
    .map((row, i) => ({ ...(row as Omit<SessionMessage, "index">), index: start + i }));
  return { session, total, start, messages };
}
