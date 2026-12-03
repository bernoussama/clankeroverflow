import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import Database from "better-sqlite3";

import { readSession, searchSessions } from "../sessions/search";
import type { SessionsDb } from "../sessions/store";

/**
 * Session-recall eval (docs/plans/2026-12-02-session-capture-spike.md, "How we know it works").
 *
 * A question is answered when `search_sessions` returns the gold session and
 * the single `read_session` page around its hit contains a gold message.
 * A second, separately reported metric ("query-read") swaps that page for one
 * `read_session` call with the same query; it never changes the first metric.
 * Questions and queries are private (built from real transcripts) and are
 * passed by path; nothing here embeds them.
 */

export type RecallQuestion = {
  id: string;
  sessionId: string;
  /** Repo key as stored on the session; scopes search the way the tool does. */
  repo: string | null;
  goldMessageIds: string[];
};

/** Question id -> 1-3 search strings, written by someone who only saw the questions. */
export type RecallQueries = Record<string, string[]>;

export type QueryResult = {
  query: string;
  /** 1-based rank of the gold session in the search results, or null. */
  rank: number | null;
  /** The page read around the gold session's hit contains a gold message. */
  hit: boolean;
  /** One query-read of the gold session (same query) contains a gold message. */
  queryReadHit: boolean;
};

export type QuestionResult = {
  id: string;
  queries: QueryResult[];
  firstQueryHit: boolean;
  anyQueryHit: boolean;
  queryReadFirstQueryHit: boolean;
  queryReadAnyQueryHit: boolean;
  /** Best (lowest) gold-session rank across queries, or null. */
  rank: number | null;
};

export type RecallReport = {
  total: number;
  strict: number;
  any: number;
  queryReadStrict: number;
  queryReadAny: number;
  /** Mean reciprocal rank of the gold session, best rank across queries. */
  mrr: number;
  mrrFirstQuery: number;
  results: QuestionResult[];
};

const SEARCH_LIMIT = 5;
const READ_LIMIT = 40;

function runQuery(
  db: SessionsDb,
  question: RecallQuestion,
  query: string,
): QueryResult {
  const hits = searchSessions(db, {
    query,
    repo: question.repo,
    allRepos: false,
    limit: SEARCH_LIMIT,
  });
  const index = hits.findIndex((hit) => hit.sessionId === question.sessionId);
  const goldHit = hits[index];
  if (!goldHit) return { query, rank: null, hit: false, queryReadHit: false };
  const page = readSession(db, {
    id: question.sessionId,
    around: goldHit.messageId,
    limit: READ_LIMIT,
    repo: question.repo,
  });
  const gold = new Set(question.goldMessageIds);
  const contains = (p: typeof page) => p?.messages.some((message) => gold.has(message.id)) ?? false;
  const queryPage = readSession(db, {
    id: question.sessionId,
    query,
    repo: question.repo,
  });
  return {
    query,
    rank: index + 1,
    hit: contains(page),
    queryReadHit: contains(queryPage),
  };
}

const reciprocal = (rank: number | null) => (rank === null ? 0 : 1 / rank);

/** Run every question's queries against `db`. A question with no queries counts as a miss. */
export function evaluateRecall(
  db: SessionsDb,
  questions: RecallQuestion[],
  queries: RecallQueries,
): RecallReport {
  const results = questions.map((question): QuestionResult => {
    const runs = (queries[question.id] ?? []).map((query) =>
      runQuery(db, question, query),
    );
    const ranks = runs.flatMap((run) => (run.rank === null ? [] : [run.rank]));
    return {
      id: question.id,
      queries: runs,
      firstQueryHit: runs[0]?.hit ?? false,
      anyQueryHit: runs.some((run) => run.hit),
      queryReadFirstQueryHit: runs[0]?.queryReadHit ?? false,
      queryReadAnyQueryHit: runs.some((run) => run.queryReadHit),
      rank: ranks.length ? Math.min(...ranks) : null,
    };
  });
  const total = results.length;
  const mean = (values: number[]) =>
    total ? values.reduce((a, b) => a + b, 0) / total : 0;
  return {
    total,
    strict: results.filter((r) => r.firstQueryHit).length,
    any: results.filter((r) => r.anyQueryHit).length,
    queryReadStrict: results.filter((r) => r.queryReadFirstQueryHit).length,
    queryReadAny: results.filter((r) => r.queryReadAnyQueryHit).length,
    mrr: mean(results.map((r) => reciprocal(r.rank))),
    mrrFirstQuery: mean(
      results.map((r) => reciprocal(r.queries[0]?.rank ?? null)),
    ),
    results,
  };
}

/** Plain-text table keyed by question id only, so it is safe to paste anywhere. */
export function renderRecallTable(report: RecallReport): string {
  const mark = (value: boolean) => (value ? "hit" : "-");
  const lines = ["id    first  any   qr-first  qr-any  rank"];
  for (const r of report.results) {
    lines.push(
      `${r.id.padEnd(5)} ${mark(r.firstQueryHit).padEnd(6)} ${mark(r.anyQueryHit).padEnd(5)} ${mark(r.queryReadFirstQueryHit).padEnd(9)} ${mark(r.queryReadAnyQueryHit).padEnd(7)} ${r.rank ?? "-"}`,
    );
  }
  lines.push(
    `strict ${report.strict}/${report.total}  any ${report.any}/${report.total}  MRR ${report.mrr.toFixed(3)} (first-query ${report.mrrFirstQuery.toFixed(3)})`,
    `query-read: strict ${report.queryReadStrict}/${report.total}  any ${report.queryReadAny}/${report.total}`,
  );
  return lines.join("\n");
}

function main() {
  const { values } = parseArgs({
    options: {
      db: { type: "string" },
      questions: { type: "string" },
      queries: { type: "string" },
      out: { type: "string" },
    },
  });
  if (!values.db || !values.questions || !values.queries) {
    throw new Error(
      "usage: --db <sessions.db> --questions <questions.json> --queries <queries.json> [--out <report.json>]",
    );
  }
  const questions = JSON.parse(
    readFileSync(values.questions, "utf8"),
  ) as RecallQuestion[];
  const queries = JSON.parse(
    readFileSync(values.queries, "utf8"),
  ) as RecallQueries;
  const db = new Database(values.db, { readonly: true, fileMustExist: true });
  try {
    const report = evaluateRecall(db, questions, queries);
    console.log(renderRecallTable(report));
    if (values.out)
      writeFileSync(values.out, JSON.stringify(report, null, 2), {
        mode: 0o600,
      });
  } finally {
    db.close();
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
