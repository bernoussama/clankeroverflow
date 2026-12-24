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

const STOPWORDS = new Set(
  `a an and are as at be but by can did do does for from had has have how i if in into is it its
   me my not of on or our so than that the their then there these they this to up was we were
   what when where which who why will with would you your`.split(/\s+/),
);

/**
 * Unique terms (case-insensitive) in query order. Stopwords are dropped so a
 * natural-language question does not OR-match nearly every message, unless the
 * query is only stopwords.
 */
const queryTerms = (query: string) => {
  const unique = new Map<string, string>();
  for (const term of query.split(/\s+/).filter(Boolean)) {
    const key = term.toLowerCase();
    if (!unique.has(key)) unique.set(key, term);
  }
  const all = [...unique.entries()];
  const kept = all.filter(([key]) => !STOPWORDS.has(key));
  return (kept.length ? kept : all).map(([, term]) => term);
};

/** Quote a term so user input can never be parsed as FTS5 syntax. */
const quoteTerm = (term: string) => `"${term.replaceAll('"', '""')}"`;

/** Terms are ORed; coverage ranking is what makes messages with all terms come first. */
const toMatchQuery = (terms: string[]) => terms.map(quoteTerm).join(" OR ");

/** `from`/`where` select candidates (alias `m` = message). */
type Scope = {
  from: string;
  where: string;
  params: Record<string, unknown>;
};

/**
 * Rank messages in `scope` that match any term: most terms first (counted by the
 * FTS tokenizer itself, one rowid set per term, so it agrees with matching;
 * a term also counts as covered by a word it prefixes, e.g. "socket" for
 * "sockets"),
 * then bm25, then ingest order for a deterministic result. Returns rowids.
 */
function rankedRowids(db: SessionsDb, terms: string[], scope: Scope) {
  const sets = terms.map(
    (_, i) =>
      `t${i} AS MATERIALIZED (SELECT rowid AS r FROM message_fts WHERE message_fts MATCH @t${i})`,
  );
  const coverage = terms.map((_, i) => `(m.rowid IN (SELECT r FROM t${i}))`).join(" + ");
  const params = Object.fromEntries(terms.map((term, i) => [`t${i}`, `${quoteTerm(term)} *`]));
  return db
    .prepare(
      `WITH ${sets.join(", ")}
       SELECT m.rowid AS rowid, m.id AS id, m.session_id AS session_id
       FROM ${scope.from}
       WHERE message_fts MATCH @match AND ${scope.where}
       ORDER BY (${coverage}) DESC, bm25(message_fts), m.ingest_seq`,
    )
    .iterate({ ...scope.params, ...params, match: toMatchQuery(terms) }) as Iterable<{
    rowid: number;
    id: string;
    session_id: string;
  }>;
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
  const limit = params.limit ?? DEFAULT_SEARCH_LIMIT;
  if (!terms.length || limit < 1) return [];
  // No repo and no explicit all-repos: never fall through to null-repo sessions.
  if (!params.allRepos && params.repo === null) return [];

  const best = new Map<string, number>();
  const rows = rankedRowids(db, terms, {
    from: "message_fts JOIN message m ON m.rowid = message_fts.rowid JOIN session s ON s.id = m.session_id",
    where: "(@all = 1 OR s.repo IS @repo)",
    params: { all: params.allRepos ? 1 : 0, repo: params.repo },
  });
  for (const row of rows) {
    if (best.has(row.session_id)) continue;
    best.set(row.session_id, row.rowid);
    if (best.size >= limit) break;
  }

  // snippet() is the expensive part: only compute it for the returned rows.
  // The CAST matters: with a plain bound `rowid = @rowid`, FTS5 ignored the
  // constraint and snippet() came from the first matching row.
  const detail = db.prepare(
    `SELECT m.id, m.session_id, s.title, COALESCE(m.ts, s.started_at) AS date, s.repo,
            snippet(message_fts, 0, '[', ']', '...', 24) AS snippet
     FROM message_fts
     JOIN message m ON m.rowid = message_fts.rowid
     JOIN session s ON s.id = m.session_id
     WHERE message_fts MATCH @match AND message_fts.rowid = CAST(@rowid AS INTEGER)`,
  );
  const match = toMatchQuery(terms);
  return [...best.values()].map((rowid) => {
    const row = detail.get({ match, rowid }) as HitRow;
    return {
      sessionId: row.session_id,
      title: row.title,
      date: row.date,
      repo: row.repo,
      snippet: row.snippet,
      messageId: row.id,
    };
  });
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
const QUERY_MAX_MESSAGES = 15;
const QUERY_TEXT_CAP = 2000;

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

/**
 * Best-matching messages of one session: each match with its neighbours,
 * chronological within the group, groups best-first, no message twice.
 * Text is capped per message and the total is bounded.
 */
function matchingMessages(db: SessionsDb, sessionId: string, query: string): SessionMessage[] {
  const terms = queryTerms(query);
  if (!terms.length) return [];
  const matched: string[] = [];
  for (const row of rankedRowids(db, terms, {
    from: "message_fts JOIN message m ON m.rowid = message_fts.rowid",
    where: "m.session_id = @sessionId",
    params: { sessionId },
  })) {
    matched.push(row.id);
    if (matched.length >= QUERY_MATCHES) break;
  }

  const ids = db
    .prepare("SELECT id FROM message WHERE session_id = ? ORDER BY ingest_seq")
    .all(sessionId) as { id: string }[];
  const position = new Map(ids.map((row, i) => [row.id, i]));
  const picked: number[] = [];
  const seen = new Set<number>();
  for (const id of matched) {
    const at = position.get(id) ?? 0;
    const group: number[] = [];
    for (let i = at - QUERY_CONTEXT; i <= at + QUERY_CONTEXT; i++) {
      if (i >= 0 && i < ids.length && !seen.has(i)) group.push(i);
    }
    if (picked.length && picked.length + group.length > QUERY_MAX_MESSAGES) break;
    for (const i of group) seen.add(i);
    picked.push(...group);
  }

  const fetch = db.prepare(
    `SELECT id, ts, role, kind, tool_name AS toolName, text FROM message WHERE id = ?`,
  );
  return picked.map((index) => {
    const row = fetch.get(ids[index]?.id) as Omit<SessionMessage, "index">;
    const text =
      row.text.length > QUERY_TEXT_CAP ? `${row.text.slice(0, QUERY_TEXT_CAP)}…` : row.text;
    return { ...row, text, index };
  });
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
