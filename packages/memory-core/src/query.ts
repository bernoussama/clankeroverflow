/**
 * Query normalization shared by the SQLite FTS5 and Postgres tsvector
 * backends (plan §3.10): normalize Unicode, treat query text as text, and
 * tokenize consistently so both engines match the same terms.
 */

export function normalizeQueryText(query: string): string {
  return query.normalize("NFKC").replace(/[\u2028\u2029]/g, " ").trim();
}

export type QueryTerms = {
  terms: string[];
  /** Lowercased original text for substring fallbacks. */
  raw: string;
};

/**
 * Tokenize into word characters only (Unicode-aware). Identifiers keep
 * underscores; everything else splits. Empty input yields no terms —
 * callers must treat that as "match nothing", never "match everything".
 */
export function queryTerms(query: string): QueryTerms {
  const normalized = normalizeQueryText(query);
  return {
    terms: normalized.split(/[^\p{L}\p{N}_]+/u).filter(Boolean),
    raw: normalized,
  };
}

/**
 * FTS5 MATCH expression: every term quoted so engine syntax stays literal,
 * terms combined as implicit ANDs.
 */
export function sqliteMatchQuery(query: string): string | undefined {
  const { terms } = queryTerms(query);
  return terms.length ? terms.map((term) => `"${term}"`).join(" ") : undefined;
}

/**
 * Postgres tsquery text: quoted literals joined with `&`. Returns undefined
 * for queries with no usable terms.
 */
export function postgresTsQueryText(query: string): string | undefined {
  const { terms } = queryTerms(query);
  return terms.length ? terms.map((term) => `${term}`).join(" & ") : undefined;
}

/**
 * Exact-identifier extraction: error codes and SCREAMING_SNAKE tokens are
 * searchable as exact phrases ahead of lexical ranking.
 */
export function exactIdentifiers(query: string): string[] {
  return [...new Set(normalizeQueryText(query).match(/[\p{Lu}\p{N}_][\p{Lu}\p{N}_]{3,}/gu) ?? [])];
}
