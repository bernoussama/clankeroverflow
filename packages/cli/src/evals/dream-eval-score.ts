/** Pure scoring helpers for the dreaming eval (dream-eval.ts). No I/O, no model calls. */

export type Verdict = "supported" | "partially" | "unsupported" | "not_checkable";
export const VERDICTS: readonly Verdict[] = [
  "supported",
  "partially",
  "unsupported",
  "not_checkable",
];

export type Grade = "correct" | "partial" | "wrong" | "abstained";
export const GRADES: readonly Grade[] = ["correct", "partial", "wrong", "abstained"];

/**
 * Split `budget` model calls across repos in proportion to message counts, at
 * least one each (so tiny repos are covered), by largest remainder. Pure;
 * the result sums to `budget` unless there are more repos than calls.
 */
export function allocateBatches(
  repos: Array<{ repo: string; messages: number }>,
  budget: number,
): Map<string, number> {
  const out = new Map(repos.map((r) => [r.repo, 1]));
  let spare = budget - repos.length;
  if (spare <= 0) return out;
  const total = repos.reduce((sum, r) => sum + r.messages, 0) || 1;
  const shares = repos.map((r) => {
    const exact = (r.messages / total) * budget;
    const extra = Math.max(0, Math.floor(exact) - 1);
    return { repo: r.repo, extra, remainder: exact - Math.floor(exact) };
  });
  for (const s of shares) {
    out.set(s.repo, 1 + s.extra);
    spare -= s.extra;
  }
  for (const s of [...shares].sort((a, b) => b.remainder - a.remainder)) {
    if (spare <= 0) break;
    out.set(s.repo, out.get(s.repo)! + 1);
    spare -= 1;
  }
  return out;
}

export function tally<T extends string>(values: T[], keys: readonly T[]): Record<T, number> {
  const out = Object.fromEntries(keys.map((k) => [k, 0])) as Record<T, number>;
  for (const v of values) out[v] += 1;
  return out;
}

/** Fraction of graded notes that are fully supported (not_checkable excluded from the denominator). */
export function supportedRate(counts: Record<Verdict, number>): number {
  const graded = counts.supported + counts.partially + counts.unsupported;
  return graded === 0 ? 0 : counts.supported / graded;
}

/**
 * True when every gold message is inside what dreaming processed for its repo
 * (ingest seq at or below the repo watermark). A missing message (null) never qualifies.
 */
export function inDreamedRange(goldSeqs: Array<number | null>, watermark: number): boolean {
  return goldSeqs.length > 0 && goldSeqs.every((seq) => seq !== null && seq <= watermark);
}

// Better grade first. Abstaining beats a wrong answer: it does not mislead.
const GRADE_RANK: Record<Grade, number> = { correct: 0, partial: 1, abstained: 2, wrong: 3 };

/** Best of the grades given (e.g. first-query vs all-queries); undefined when none. */
export function bestGrade(...grades: Array<Grade | undefined>): Grade | undefined {
  return grades
    .filter((g): g is Grade => g !== undefined)
    .sort((a, b) => GRADE_RANK[a] - GRADE_RANK[b])[0];
}

const SECRET_PATTERNS: Record<string, RegExp> = {
  "sk-": /\bsk-[A-Za-z0-9_-]{8,}/g,
  ghp_: /\bghp_[A-Za-z0-9]{8,}/g,
  github_pat_: /\bgithub_pat_[A-Za-z0-9_]{8,}/g,
  "xox[bp]-": /\bxox[bp]-[A-Za-z0-9-]{8,}/g,
  AKIA: /\bAKIA[0-9A-Z]{12,}/g,
  "glpat-": /\bglpat-[A-Za-z0-9_-]{8,}/g,
  "private key": /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END|$)/g,
  "password value": /"password"\s*:\s*"(?!\[?(?:redacted|REDACTED|\*+)\]?")[^"]+"/gi,
};

/** Count secret-looking strings per pattern across `texts`. */
export function countSecrets(texts: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, pattern] of Object.entries(SECRET_PATTERNS)) {
    out[name] = texts.reduce((sum, t) => sum + (t.match(pattern)?.length ?? 0), 0);
  }
  return out;
}

/** Elements of `after` that are not in `before`. */
export function newFiles(before: string[], after: string[]): string[] {
  const seen = new Set(before);
  return after.filter((f) => !seen.has(f));
}

/** Distinct `"cwd": "<path>"` values in JSONL transcript text (Claude and Codex both record one). */
export function transcriptCwds(text: string): string[] {
  const out = new Set<string>();
  for (const match of text.matchAll(/"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
    out.add(JSON.parse(`"${match[1]}"`) as string);
  }
  return [...out];
}

/** Greedy packing in order: a group closes at `maxItems` or when adding the next item would pass `maxChars`. */
export function packGroups<T>(
  items: T[],
  size: (item: T) => number,
  maxItems: number,
  maxChars: number,
): T[][] {
  const groups: T[][] = [];
  let current: T[] = [];
  let chars = 0;
  for (const item of items) {
    const s = size(item);
    if (current.length > 0 && (current.length >= maxItems || chars + s > maxChars)) {
      groups.push(current);
      current = [];
      chars = 0;
    }
    current.push(item);
    chars += s;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

export const mean = (values: number[]) =>
  values.length === 0 ? 0 : Math.round(values.reduce((a, b) => a + b, 0) / values.length);
