import { randomUUID } from "node:crypto";

import type {
  BackendLearnResult,
  DismissSolutionInput,
  LearnSolutionInput,
  LogSolutionInput,
  PendingQueueRecord,
  RecordSolutionUseInput,
  ReportSolutionConflictInput,
  SearchSolutionsInput,
  SolutionBackend,
  SolutionResult,
  StoredSolution,
  SyncResult,
  VoteSolutionInput,
} from "./backend";
import { openLocalDb, type LocalDb } from "./local-db";
import {
  safeErrorMessage,
  sanitizeForLog,
  sanitizeList,
  sanitizeStructuredSolution,
  sanitizeText,
} from "./sanitize";

type SearchRow = SolutionResult & {
  rank: number;
  root_cause?: string;
  verification?: string;
  fingerprints?: string;
  framework?: string;
  runtime?: string;
  package_manager?: string;
  package_context?: string;
  dependency_context?: string;
  scope?: string;
  repository_id?: string;
  confidence?: string;
  status?: string;
  visibility?: string;
  revision?: number;
  episode_evidence_ids?: string;
  created_at?: string;
  updated_at?: string;
};

function nowIso() {
  return new Date().toISOString();
}

export class FtsQuerySyntaxError extends Error {}

/** FTS5 column names backed by the solution_fts(problem, solution, tags) table. */
const FTS_COLUMNS = new Set(["problem", "solution", "tags"]);
/** Bare uppercase FTS5 boolean operators. */
const FTS_BOOLEAN_OPERATORS = new Set(["AND", "OR", "NOT"]);

function ftsSyntaxError(message: string): never {
  throw new FtsQuerySyntaxError(
    `${message} Valid FTS5 syntax: quoted "phrases", prefix term*, ` +
      `column:term, term AND/OR/NOT term, (group), NEAR(term term [, N]). ` +
      `To search for these words literally, wrap the whole query in double quotes.`,
  );
}

/**
 * Quote a bare term/phrase for FTS5 as a string literal, escaping embedded
 * double quotes by doubling them.
 */
function quoteFtsTerm(term: string) {
  return `"${term.replaceAll('"', '""')}"`;
}

type FtsToken =
  | { type: "phrase"; value: string }
  | { type: "word"; value: string }
  | { type: "operator"; value: "AND" | "OR" | "NOT" }
  | { type: "lparen" }
  | { type: "rparen" };

/**
 * Tokenize a query into FTS5-aware tokens, respecting double-quoted phrases and
 * parentheses. Throws on unterminated quotes or unbalanced parentheses; the
 * caller validates the resulting token stream against FTS5 grammar.
 */
function tokenizeFtsQuery(query: string): FtsToken[] {
  const tokens: FtsToken[] = [];
  let current = "";
  let inQuotes = false;

  const flushWord = () => {
    const word = current.trim();
    current = "";
    if (!word) return;
    if (FTS_BOOLEAN_OPERATORS.has(word)) {
      tokens.push({ type: "operator", value: word as "AND" | "OR" | "NOT" });
    } else {
      tokens.push({ type: "word", value: word });
    }
  };

  for (let i = 0; i < query.length; i += 1) {
    const char = query[i]!;
    if (inQuotes) {
      current += char;
      if (char === '"') inQuotes = false;
      continue;
    }
    if (char === '"') {
      current += char;
      inQuotes = true;
      continue;
    }
    // Capture a whole NEAR(...) expression as one token so the comma-separated
    // form (e.g. NEAR(token, nft, 5)) survives as a unit and can be normalized
    // to FTS5's space-separated form. Parens inside quotes are already handled
    // above by the inQuotes branch.
    if (char === "(" && /^NEAR$/i.test(current.trim())) {
      const near = captureNear(query, i);
      current = "";
      tokens.push({ type: "word", value: near.value });
      i = near.endIndex;
      continue;
    }
    if (char === "(" || char === ")") {
      flushWord();
      tokens.push(char === "(" ? { type: "lparen" } : { type: "rparen" });
      continue;
    }
    if (/\s/.test(char)) {
      flushWord();
      continue;
    }
    current += char;
  }
  if (inQuotes) ftsSyntaxError("unterminated double-quoted phrase.");
  flushWord();
  return tokens;
}

/**
 * Normalize a `NEAR(...)` expression to FTS5's space-separated form. FTS5 wants
 * `NEAR(term1 term2 [, N])` where terms are space-separated and the optional
 * integer distance follows a comma. The forgiving comma-separated form
 * `NEAR(a, b, 5)` is translated by replacing term-separating commas with spaces
 * while preserving a trailing `, N` distance argument.
 */
function normalizeNear(raw: string): string {
  const match = raw.match(/^NEAR\s*\((.*)\)$/is);
  if (!match) ftsSyntaxError("malformed NEAR(...) expression.");
  const inner = match[1]!.trim();
  if (!inner) ftsSyntaxError("NEAR(...) needs at least one term.");
  // Split on commas, drop empties, so "a, b, 5" -> ["a","b","5"] and "a b, 5" -> ["a b","5"].
  const parts = inner
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  // A trailing bare integer is the NEAR distance; keep it after a comma.
  const last = parts[parts.length - 1];
  const distance = parts.length >= 2 && /^\d+$/.test(last!) ? `, ${last}` : "";
  const terms = (distance ? parts.slice(0, -1) : parts).join(" ").trim();
  if (!terms) ftsSyntaxError("NEAR(...) needs at least one term.");
  return `NEAR(${terms}${distance})`;
}

/**
 * Capture a `NEAR(...)` expression starting at the `(` located at `parenIndex`,
 * returning the raw text (including `NEAR(` ... `)`) and the index of the final
 * `)`. Terms inside are left as-is; the caller normalizes commas to spaces.
 */
function captureNear(query: string, parenIndex: number): { value: string; endIndex: number } {
  let depth = 0;
  let j = parenIndex;
  for (; j < query.length; j += 1) {
    const char = query[j]!;
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  if (depth !== 0) ftsSyntaxError('unmatched "(" in NEAR(...) expression.');
  return { value: query.slice(parenIndex - 4, j + 1), endIndex: j };
}

/** Convert a quoted `"..."` token (with surrounding quotes) into a phrase token. */
function phraseToken(raw: string): FtsToken {
  // Strip the outer quotes; inner content is the literal phrase.
  const value = raw.slice(1, -1).trim();
  return { type: "phrase", value };
}

/** Re-tokenize so quoted phrases are recognized as phrase tokens. */
function withPhrases(tokens: FtsToken[]): FtsToken[] {
  return tokens.map((token) =>
    token.type === "word" && token.value.startsWith('"') && token.value.endsWith('"')
      ? phraseToken(token.value)
      : token,
  );
}

/** A query is "advanced" if it uses any operator, parenthesis, or column filter. */
function isAdvancedQuery(tokens: FtsToken[]) {
  return tokens.some((token) => {
    if (token.type === "operator" || token.type === "lparen" || token.type === "rparen")
      return true;
    if (token.type === "word") {
      // Column filter (col:term) or prefix term (term*) or NEAR(.
      if (/^[a-z]+:/i.test(token.value)) return true;
      if (/^NEAR\s*\(/i.test(token.value)) return true;
    }
    return false;
  });
}

/**
 * Render a single word/phrase token as an FTS5 term, handling column filters
 * (`col:term`), prefix terms (`term*`), and rejecting stray operators/special
 * chars. Bare negation (`-term`) is rejected because FTS5 requires a positive
 * term first.
 */
function renderAdvancedTerm(token: Extract<FtsToken, { value: string }>): string {
  if (token.type === "phrase") return quoteFtsTerm(token.value);

  let value = token.value;
  let column: string | undefined;

  const columnMatch = value.match(/^([a-z]+):(.*)$/i);
  if (columnMatch) {
    column = columnMatch[1]!.toLowerCase();
    if (!FTS_COLUMNS.has(column)) {
      ftsSyntaxError(`unknown FTS5 column "${column}". Valid columns: problem, solution, tags.`);
    }
    value = columnMatch[2] ?? "";
    if (!value) ftsSyntaxError("FTS5 column filter is missing a term.");
  }

  if (value.startsWith("-")) {
    ftsSyntaxError('bare "-term" negation needs a positive term first; use FTS5 NOT instead.');
  }
  // Reject chars that aren't valid FTS5 term syntax at this position.
  if (/[~'=]/.test(value)) ftsSyntaxError(`invalid character in term "${token.value}".`);

  const isPrefix = value.endsWith("*");
  const clean = (isPrefix ? value.slice(0, -1) : value).replace(/[^\p{L}\p{N}_-]+/gu, " ").trim();
  if (!clean) ftsSyntaxError(`empty term in "${token.value}".`);

  const quoted = quoteFtsTerm(clean);
  const body = column ? `${column} : ${quoted}` : quoted;
  return isPrefix ? `${body}*` : body;
}

/**
 * Build an FTS5 MATCH expression from an "advanced" token stream. Adjacent terms
 * are allowed (FTS5 treats them as implicit AND). Explicit operators must sit
 * between terms; a leading operator, a doubled operator, or a dangling operator
 * at the end are rejected.
 */
function buildAdvancedQuery(tokens: FtsToken[]) {
  const parts: string[] = [];
  let openParens = 0;
  // expectTerm === true means the next token must be a term/group; false means
  // it must be a term (implicit AND) or an explicit operator.
  let expectTerm = true;

  for (const token of tokens) {
    switch (token.type) {
      case "lparen": {
        if (!expectTerm) parts.push("AND"); // implicit AND before a group
        parts.push("(");
        openParens += 1;
        expectTerm = true;
        break;
      }
      case "rparen": {
        if (expectTerm) ftsSyntaxError('")" appears where a term is expected.');
        if (openParens === 0) ftsSyntaxError('unmatched ")" in query.');
        parts.push(")");
        openParens -= 1;
        break;
      }
      case "operator": {
        if (expectTerm) {
          if (token.value === "NOT") {
            ftsSyntaxError('"NOT" needs a term before it; leading negation is invalid.');
          }
          ftsSyntaxError(`operator "${token.value}" appears at the start of the query.`);
        }
        parts.push(token.value);
        expectTerm = true;
        break;
      }
      default: {
        // word or phrase term (incl. column filters / NEAR).
        if (!expectTerm) parts.push("AND"); // implicit AND between adjacent terms
        parts.push(
          token.type === "word" && /^NEAR\s*\(/i.test(token.value)
            ? normalizeNear(token.value)
            : renderAdvancedTerm(token),
        );
        expectTerm = false;
        break;
      }
    }
  }

  if (openParens !== 0) ftsSyntaxError('unmatched "(" in query.');
  if (expectTerm) ftsSyntaxError("query ends with an operator but no term.");

  return parts.join(" ");
}

/**
 * Simple-mode query: every term/phrase becomes a quoted FTS5 string literal
 * joined with implicit AND. URLs are already broken into fragments by the
 * caller. Leading `-` on a term is rejected (FTS5 doesn't support bare negation
 * without a positive term).
 */
function buildSimpleQuery(query: string) {
  const phrases = [...query.matchAll(/"([^"]+)"/g)].map((match) => match[1]?.trim() ?? "");
  const withoutPhrases = query.replace(/"[^"]+"/g, " ");
  // Bare FTS5 metacharacters that don't form part of a normal term indicate the
  // user meant advanced syntax; reject them rather than silently dropping.
  if (/[~=]/.test(withoutPhrases)) {
    ftsSyntaxError(
      `the query contains FTS5 operators (~ or =) that need advanced syntax. ` +
        `Drop them or use explicit AND/OR/NOT operators.`,
    );
  }
  const terms = withoutPhrases.match(/[\p{L}\p{N}_][\p{L}\p{N}_./:-]*/gu) ?? [];
  const rendered = [...phrases, ...terms]
    .map((term) => {
      // Treat a leading hyphen (e.g. "sqlite -wal") as punctuation, not FTS5
      // NOT: strip it so the term still matches. Bare negation must be spelled
      // out explicitly with the FTS5 NOT operator in advanced mode.
      const stripped = term.replace(/^-+/, "");
      const clean = stripped.replace(/[^\p{L}\p{N}_-]+/gu, " ").trim();
      return clean ? quoteFtsTerm(clean) : "";
    })
    .filter(Boolean);
  return rendered.join(" ");
}

/** Break URLs into space-separated word fragments before further parsing. */
function normalizeUrls(query: string) {
  return query.replace(/https?:\/\/\S+/gi, (match) => match.replace(/[/:.?=&%#-]+/g, " "));
}

/**
 * Translate a user search query into an FTS5 MATCH expression. When the query
 * uses FTS5 operators (AND/OR/NOT, NEAR, column filters, prefix terms), they're
 * honored; otherwise it's treated as a simple all-terms-AND search. Malformed
 * FTS5 syntax throws {@link FtsQuerySyntaxError} with an actionable message.
 * The result is always bound as a MATCH parameter, so this never touches SQL.
 */
export function ftsQuery(query: string) {
  const trimmed = normalizeUrls(query).trim();
  if (!trimmed) return "";
  const tokens = withPhrases(tokenizeFtsQuery(trimmed));
  if (tokens.length === 0) return "";
  return isAdvancedQuery(tokens) ? buildAdvancedQuery(tokens) : buildSimpleQuery(trimmed);
}

export function localRelaxedFtsQuery(query: string) {
  const normalized = query
    .replace(/https?:\/\/\S+/gi, (match) => match.replace(/[/:.?=&%#-]+/g, " "))
    .trim();
  const phrases = [...normalized.matchAll(/"([^"]+)"/g)]
    .map((match) => match[1]?.replace(/[^\p{L}\p{N}_-]+/gu, " ").trim() ?? "")
    .filter(Boolean)
    .map((phrase) => `"${phrase.replaceAll('"', '""')}"`);
  const terms = normalized
    .replace(/"[^"]+"/g, " ")
    .match(/[\p{L}\p{N}_][\p{L}\p{N}_./:-]*/gu)
    ?.flatMap((term) =>
      term
        .replace(/[^\p{L}\p{N}_-]+/gu, " ")
        .trim()
        .split(/\s+/),
    )
    .filter(Boolean)
    .map((term) => `"${term.replaceAll('"', '""')}"*`);
  return [...new Set([...phrases, ...(terms ?? [])])].join(" OR ");
}

function parseJsonList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value !== "string" || !value.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
}

function mapSearchRow(row: SearchRow): SolutionResult {
  const scope = row.scope === "repository" ? "repository" : "workspace";
  const confidence = row.confidence === "high" ? "high" : "medium";
  const statuses = new Set([
    "provisional",
    "verified",
    "needs_revalidation",
    "disputed",
    "superseded",
    "reverted",
    "legacy",
    "legacy_unverified",
  ]);
  const status = statuses.has(String(row.status))
    ? (row.status as SolutionResult["status"])
    : "legacy";
  return {
    id: row.id,
    problem: row.problem,
    solution: row.solution,
    fix: row.solution,
    rootCause: row.root_cause ?? "",
    verification: row.verification ?? "",
    fingerprints: parseJsonList(row.fingerprints),
    score: row.score,
    tags: row.tags,
    framework: row.framework ?? "",
    runtime: row.runtime ?? "",
    packageManager: row.package_manager ?? "",
    packageContext: row.package_context ?? "",
    dependencyContext: row.dependency_context ?? "",
    scope,
    repositoryId: row.repository_id ?? "",
    confidence,
    status,
    visibility: row.visibility === "workspace" ? "workspace" : "local_only",
    revision: row.revision ?? 1,
    episodeEvidenceIds: parseJsonList(row.episode_evidence_ids),
    whyMatched: row.rank === undefined ? undefined : "keyword match",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

type LocalSearchOptions = Pick<SearchSolutionsInput, "includeLegacy" | "scope" | "repositoryId">;

function searchLocalKeywordExpression(
  db: LocalDb,
  query: string,
  limit: number,
  options: LocalSearchOptions = {},
) {
  if (!query) return [];

  const predicates = [
    "solution.status NOT IN ('legacy', 'legacy_unverified', 'reverted', 'disputed')",
  ];
  const params: Array<string | number> = [query, Math.max(limit, 40)];
  if (options.includeLegacy) predicates.shift();
  if (options.scope) {
    predicates.push("solution.scope = ?");
    params.push(options.scope);
  }
  if (options.repositoryId) {
    predicates.push("solution.repository_id = ?");
    params.push(options.repositoryId);
  }
  params.push(limit);
  const whereClause = predicates.length ? predicates.join(" AND ") : "1=1";

  return db
    .prepare(
      `WITH fts_matches AS (
         SELECT rowid, bm25(solution_fts) AS rank
         FROM solution_fts
         WHERE solution_fts MATCH ?
         ORDER BY rank ASC
         LIMIT ?
       )
       SELECT solution.id, solution.problem, solution.solution, solution.tags, solution.score,
              solution.root_cause, solution.verification, solution.fingerprints,
              solution.framework, solution.runtime, solution.package_manager,
              solution.package_context, solution.dependency_context, solution.scope,
              solution.repository_id, solution.confidence, solution.status,
              solution.visibility, solution.revision, solution.episode_evidence_ids,
              solution.created_at, solution.updated_at,
              fts_matches.rank AS rank
       FROM fts_matches
       JOIN solution ON solution.rowid = fts_matches.rowid
       WHERE ${whereClause}
       ORDER BY rank ASC, solution.score DESC, solution.created_at DESC
       LIMIT ?`,
    )
    .all(...params)
    .map((row) => mapSearchRow(row as SearchRow));
}

export function searchLocalKeywordExact(db: LocalDb, queryText: string, limit: number) {
  return searchLocalKeywordExpression(db, ftsQuery(queryText.trim()), limit);
}

export function searchLocalKeywordRelaxed(db: LocalDb, queryText: string, limit: number) {
  return searchLocalKeywordExpression(db, localRelaxedFtsQuery(queryText.trim()), limit);
}

export function searchLocalKeyword(db: LocalDb, queryText: string, limit: number) {
  const exact = searchLocalKeywordExact(db, queryText, limit);
  if (exact.length >= limit) return exact;
  const relaxed = searchLocalKeywordRelaxed(db, queryText, Math.max(limit, 40));
  const seen = new Set(exact.map((result) => result.id));
  return [...exact, ...relaxed.filter((result) => !seen.has(result.id))].slice(0, limit);
}

export class LocalBackend implements SolutionBackend {
  private db: LocalDb;

  constructor(dbPath: string) {
    this.db = openLocalDb(dbPath);
  }

  close(): void {
    this.db.close();
  }

  async log(input: LogSolutionInput): Promise<{ id: string; warning?: string }> {
    const problem = sanitizeText(input.problem, "problem");
    const solution = sanitizeText(input.solution, "solution");
    const tags = sanitizeList(input.tags ?? "", "tags");
    const id = randomUUID();
    const timestamp = nowIso();
    const tagText = tags.values.length ? tags.values.join(",") : null;

    const insert = this.db.transaction(() => {
      const info = this.db
        .prepare(
          `INSERT INTO solution (
             id, problem, solution, tags, score, created_at, updated_at,
             root_cause, verification, fingerprints, status, visibility, revision
           ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, '[]', 'legacy_unverified', 'local_only', 1)`,
        )
        .run(
          id,
          problem.value,
          solution.value,
          tagText,
          timestamp,
          timestamp,
          "Legacy compatibility entry; explicit verification was not supplied.",
          "Not verified by learn_solution.",
        );

      this.db
        .prepare(
          `INSERT INTO solution_fts (rowid, problem, solution, tags)
           VALUES (?, ?, ?, ?)`,
        )
        .run(info.lastInsertRowid, problem.value, solution.value, tagText);
    });

    insert.immediate();
    return {
      id,
      warning: "Stored locally as legacy_unverified; it is excluded from default search.",
    };
  }

  async learn(input: LearnSolutionInput): Promise<BackendLearnResult> {
    const sanitized = sanitizeStructuredSolution(input);
    const id = randomUUID();
    const timestamp = nowIso();
    const status =
      input.status === "legacy_unverified"
        ? "legacy_unverified"
        : input.status === "provisional"
          ? "provisional"
          : sanitized.episodeEvidenceIds.length > 0
            ? "verified"
            : "provisional";
    const visibility = input.visibility === "workspace" ? "workspace" : "local_only";
    const tags = sanitized.tags.length ? sanitized.tags.join(",") : null;
    const body = structuredBody(sanitized);
    const payload = JSON.stringify({
      ...sanitized,
      id,
      status: "provisional",
      visibility: "workspace",
    });
    const queueId = input.queueRemote ? randomUUID() : null;

    const insert = this.db.transaction(() => {
      const info = this.db
        .prepare(
          `INSERT INTO solution (
             id, problem, solution, tags, score, created_at, updated_at,
             root_cause, verification, fingerprints, framework, runtime,
             package_manager, package_context, dependency_context, scope,
             repository_id, confidence, status, visibility, revision, episode_evidence_ids
           ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          sanitized.problem,
          body,
          tags,
          timestamp,
          timestamp,
          sanitized.rootCause,
          sanitized.verification,
          JSON.stringify(sanitized.fingerprints),
          sanitized.framework,
          sanitized.runtime,
          sanitized.packageManager,
          sanitized.packageContext,
          sanitized.dependencyContext,
          sanitized.scope,
          sanitized.repositoryId,
          sanitized.confidence,
          status,
          visibility,
          1,
          JSON.stringify(sanitized.episodeEvidenceIds),
        );
      this.db
        .prepare("INSERT INTO solution_fts (rowid, problem, solution, tags) VALUES (?, ?, ?, ?)")
        .run(info.lastInsertRowid, sanitized.problem, body, tags);
      this.db
        .prepare(
          `INSERT INTO solution_revision
             (id, solution_id, revision, status, payload, evidence, created_at)
           VALUES (?, ?, 1, ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          id,
          status,
          payload,
          JSON.stringify(sanitized.episodeEvidenceIds),
          timestamp,
        );
      if (queueId) {
        // The queue row is committed in the same transaction as the durable
        // local solution, before the caller attempts remote publication.
        this.db
          .prepare(
            `INSERT INTO pending_queue
               (id, operation, solution_id, payload, status, attempts, created_at, updated_at)
             VALUES (?, 'learn', ?, ?, 'pending', 0, ?, ?)`,
          )
          .run(queueId, id, payload, timestamp, timestamp);
      }
    });
    insert.immediate();

    return {
      id,
      status,
      queued: Boolean(queueId),
      warning: sanitized.warnings.join(" ") || undefined,
    };
  }

  async search(input: SearchSolutionsInput): Promise<SolutionResult[]> {
    if (!input.query.trim()) {
      throw new Error("search query must not be empty");
    }
    const exact = searchLocalKeywordExpression(
      this.db,
      ftsQuery(input.query.trim()),
      input.limit,
      input,
    );
    if (input.keywordStrategy === "exact" || exact.length >= input.limit) return exact;
    const relaxed = searchLocalKeywordExpression(
      this.db,
      localRelaxedFtsQuery(input.query.trim()),
      Math.max(input.limit, 40),
      input,
    );
    const seen = new Set(exact.map((result) => result.id));
    return [...exact, ...relaxed.filter((result) => !seen.has(result.id))].slice(0, input.limit);
  }

  searchExactKeyword(input: { query: string; limit: number }) {
    return Promise.resolve(searchLocalKeywordExact(this.db, input.query, input.limit));
  }

  async getSolution(id: string): Promise<StoredSolution> {
    const row = this.db
      .prepare(
        `SELECT id, problem, solution, tags, score, root_cause, verification, fingerprints,
                framework, runtime, package_manager, package_context, dependency_context,
                scope, repository_id, confidence, status, visibility, revision,
                episode_evidence_ids, created_at, updated_at
         FROM solution WHERE id = ?`,
      )
      .get(id) as SearchRow | undefined;
    if (!row) throw new Error(`Local solution not found: ${sanitizeForLog(id, "solution_id")}`);
    const result = mapSearchRow(row);
    return {
      ...result,
      rootCause: result.rootCause ?? "",
      fix: result.fix ?? result.solution,
      verification: result.verification ?? "",
      fingerprints: parseJsonList(row.fingerprints),
      framework: result.framework ?? "",
      runtime: result.runtime ?? "",
      packageManager: result.packageManager ?? "",
      packageContext: result.packageContext ?? "",
      dependencyContext: result.dependencyContext ?? "",
      scope: result.scope ?? "workspace",
      repositoryId: result.repositoryId ?? "",
      confidence: result.confidence ?? "medium",
      status: result.status ?? "legacy",
      visibility: result.visibility ?? "local_only",
      revision: result.revision ?? 1,
      episodeEvidenceIds: parseJsonList(row.episode_evidence_ids),
    };
  }

  async dismissSolution(input: DismissSolutionInput): Promise<void> {
    const reason = sanitizeText(input.reason ?? "", "reason");
    const timestamp = nowIso();
    const solution = this.db.prepare("SELECT id FROM solution WHERE id = ?").get(input.solutionId);
    if (!solution)
      throw new Error(
        `Local solution not found: ${sanitizeForLog(input.solutionId, "solution_id")}`,
      );
    this.db
      .prepare(
        `INSERT INTO solution_dismissal (id, solution_id, episode_id, reason, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        input.solutionId,
        sanitizeForLog(input.episodeId, "episode_id"),
        reason.value,
        timestamp,
      );
  }

  async recordSolutionUse(input: RecordSolutionUseInput): Promise<void> {
    if (!["decisive", "partial", "ineffective"].includes(input.outcome)) {
      throw new Error("outcome must be decisive, partial, or ineffective");
    }
    const applied = sanitizeText(input.appliedSummary, "applied_summary");
    const evidence = sanitizeEvidence(input.verificationEvidence);
    const solution = this.db.prepare("SELECT id FROM solution WHERE id = ?").get(input.solutionId);
    if (!solution)
      throw new Error(
        `Local solution not found: ${sanitizeForLog(input.solutionId, "solution_id")}`,
      );
    this.db
      .prepare(
        `INSERT INTO solution_use
           (id, solution_id, episode_id, outcome, applied_summary, verification_evidence, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        input.solutionId,
        sanitizeForLog(input.episodeId, "episode_id"),
        input.outcome,
        applied.value,
        evidence,
        nowIso(),
      );
  }

  async reportSolutionConflict(input: ReportSolutionConflictInput): Promise<void> {
    const summary = sanitizeText(input.conflictSummary, "conflict_summary");
    const evidence = sanitizeEvidence(input.evidence);
    const solution = this.db.prepare("SELECT id FROM solution WHERE id = ?").get(input.solutionId);
    if (!solution)
      throw new Error(
        `Local solution not found: ${sanitizeForLog(input.solutionId, "solution_id")}`,
      );
    this.db
      .prepare(
        `INSERT INTO solution_conflict
           (id, solution_id, episode_id, conflict_summary, evidence, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        input.solutionId,
        input.episodeId ? sanitizeForLog(input.episodeId, "episode_id") : null,
        summary.value,
        evidence,
        nowIso(),
      );
  }

  listPendingQueue(): PendingQueueRecord[] {
    return this.db
      .prepare(
        `SELECT id, operation, solution_id, payload, status, attempts, last_error,
                created_at, updated_at
         FROM pending_queue
         WHERE status IN ('pending', 'failed')
         ORDER BY created_at ASC`,
      )
      .all()
      .map((row) => {
        const value = row as {
          id: string;
          operation: PendingQueueRecord["operation"];
          solution_id?: string;
          payload: string;
          status: PendingQueueRecord["status"];
          attempts: number;
          last_error?: string | null;
          created_at: string;
          updated_at: string;
        };
        return {
          id: value.id,
          operation: value.operation,
          solutionId: value.solution_id,
          payload: value.payload,
          status: value.status,
          attempts: value.attempts,
          lastError: value.last_error,
          createdAt: value.created_at,
          updatedAt: value.updated_at,
        };
      });
  }

  markPendingInFlight(id: string) {
    this.db
      .prepare(
        `UPDATE pending_queue
         SET status = 'in_flight', attempts = attempts + 1, updated_at = ?
         WHERE id = ?`,
      )
      .run(nowIso(), id);
  }

  markPendingSynced(id: string) {
    this.db
      .prepare(
        "UPDATE pending_queue SET status = 'synced', last_error = NULL, updated_at = ? WHERE id = ?",
      )
      .run(nowIso(), id);
  }

  markPendingFailed(id: string, error: unknown) {
    this.db
      .prepare(
        "UPDATE pending_queue SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?",
      )
      .run(safeErrorMessage(error), nowIso(), id);
  }

  async status() {
    const totalSolutions = (
      this.db.prepare("SELECT COUNT(*) AS count FROM solution").get() as { count: number }
    ).count;
    const pendingQueue = (
      this.db
        .prepare(
          "SELECT COUNT(*) AS count FROM pending_queue WHERE status IN ('pending', 'failed')",
        )
        .get() as { count: number }
    ).count;
    const integrity = this.db.pragma("integrity_check", { simple: true });
    return { totalSolutions, pendingQueue, integrity: integrity === "ok", fts5: true };
  }

  async vote(input: VoteSolutionInput): Promise<void> {
    const nextVote = input.isUpvote ? "up" : "down";
    const update = this.db.transaction(() => {
      const solution = this.db.prepare("SELECT id FROM solution WHERE id = ?").get(input.id);
      if (!solution) {
        throw new Error(`Local solution not found: ${sanitizeForLog(input.id, "solution_id")}`);
      }

      const previous = this.db
        .prepare("SELECT vote FROM solution_vote WHERE solution_id = ?")
        .get(input.id) as { vote: "up" | "down" } | undefined;
      if (previous?.vote === nextVote) {
        return;
      }

      const previousValue = previous?.vote === "up" ? 1 : previous?.vote === "down" ? -1 : 0;
      const nextValue = nextVote === "up" ? 1 : -1;
      const delta = nextValue - previousValue;
      const timestamp = nowIso();

      this.db
        .prepare(
          `INSERT INTO solution_vote (solution_id, vote, created_at)
           VALUES (?, ?, ?)
           ON CONFLICT(solution_id) DO UPDATE SET vote = excluded.vote, created_at = excluded.created_at`,
        )
        .run(input.id, nextVote, timestamp);
      this.db
        .prepare("UPDATE solution SET score = score + ?, updated_at = ? WHERE id = ?")
        .run(delta, timestamp, input.id);
    });

    update.immediate();
  }
}

function structuredBody(input: ReturnType<typeof sanitizeStructuredSolution>) {
  const context = [
    input.framework ? `- Framework: ${input.framework}` : "",
    input.runtime ? `- Runtime: ${input.runtime}` : "",
    input.packageManager ? `- Package manager: ${input.packageManager}` : "",
    input.packageContext ? `- Package: ${input.packageContext}` : "",
    input.dependencyContext ? `- Dependencies: ${input.dependencyContext}` : "",
    input.fingerprints.length ? `- Fingerprints: ${input.fingerprints.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  return [
    `## Root Cause\n${input.rootCause}`,
    `## Verified Fix\n${input.solution}`,
    `## Verification\n${input.verification}`,
    context ? `## Reusable Context\n${context}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function sanitizeEvidence(value: string | { [key: string]: unknown }) {
  if (typeof value === "string") return sanitizeText(value, "verification_evidence").value;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("verification evidence must be text or an object");
  }
  const entries = Object.entries(value).map(([key, item]) => {
    const safeKey = sanitizeText(key, "evidence_key").value;
    const safeValue = sanitizeText(String(item), `evidence.${safeKey}`).value;
    return [safeKey, safeValue];
  });
  return JSON.stringify(Object.fromEntries(entries));
}

export async function syncPendingQueue(
  local: LocalBackend,
  remote: Pick<
    SolutionBackend,
    "learn" | "dismissSolution" | "recordSolutionUse" | "reportSolutionConflict"
  >,
): Promise<SyncResult> {
  const pending = local.listPendingQueue();
  let synced = 0;
  const warnings: string[] = [];
  for (const item of pending) {
    local.markPendingInFlight(item.id);
    try {
      const payload = JSON.parse(item.payload) as Record<string, unknown>;
      switch (item.operation) {
        case "learn":
          await remote.learn({
            ...(payload as unknown as LearnSolutionInput),
            queueRemote: false,
            status: "provisional",
          });
          break;
        case "dismiss":
          await remote.dismissSolution(payload as unknown as DismissSolutionInput);
          break;
        case "record_use":
          await remote.recordSolutionUse(payload as unknown as RecordSolutionUseInput);
          break;
        case "report_conflict":
          await remote.reportSolutionConflict(payload as unknown as ReportSolutionConflictInput);
          break;
      }
      local.markPendingSynced(item.id);
      synced += 1;
    } catch (error) {
      local.markPendingFailed(item.id, error);
      warnings.push(`Queue item ${sanitizeForLog(item.id, "queue_id")} remains pending.`);
    }
  }
  return {
    attempted: pending.length,
    synced,
    remaining: local.listPendingQueue().length,
    warnings,
  };
}
