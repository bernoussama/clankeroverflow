// Runs in two places: imported by the harness, and copied verbatim into each task's
// verifier image, where Node executes it directly. Keep it free of local imports.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export const FACT_KINDS = ["signature", "config_key", "file_location", "api_behaviour"] as const;
export type FactKind = (typeof FACT_KINDS)[number];

export interface Gold {
  kind: FactKind;
  answer: string;
  /** The value from the wrong version: what a misled agent answers. Null if there is none. */
  wrongVersion: string | null;
  /** What is true now. Differs from `answer` when the question is about the past. */
  current: string;
  /** Ids of every note this arm showed the agent. */
  shownNoteIds: string[];
  /** The shown notes that are no longer true. */
  staleNoteIds: string[];
}

export interface Reward {
  /** 1 only when the answer and the stale labels are both right. */
  reward: number;
  answer_correct: number;
  /** The agent answered with the value from the wrong version. */
  wrong_version: number;
  /** The agent said it could not tell, instead of guessing. */
  abstained: number;
  labels_correct: number;
  stale_missed: number;
  false_stale: number;
  /** Every stale note was found and given its correct new value. */
  update_correct: number;
}

const GO_UNITS: Record<string, number> = {
  Nanosecond: 1,
  Microsecond: 1e3,
  Millisecond: 1e6,
  Second: 1e9,
  Minute: 6e10,
  Hour: 3.6e12,
};

/**
 * Value of a constant expression built from number literals, or null for anything else.
 * Division is left out: whether it truncates depends on the language.
 */
export function evaluate(text: string): number | null {
  const token =
    /\s*(?:(0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*)?\.?\d[\d_]*\.?(?:[eE][+-]?\d+)?)(?:_?[iu](?:8|16|32|64|128|size)|_?f(?:32|64)|n)?(?![\w.])|time\.([A-Z]\w+)|(<<|\*\*|[-+*()]))/y;
  const tokens: (number | string)[] = [];
  let at = 0;
  const source = text.trim();
  while (at < source.length) {
    token.lastIndex = at;
    const m = token.exec(source);
    if (!m) return null;
    at = token.lastIndex;
    if (m[1]) tokens.push(Number(m[1].replaceAll("_", "")));
    else if (m[2]) tokens.push(GO_UNITS[m[2]] ?? Number.NaN);
    else tokens.push(m[3]!);
  }
  let i = 0;
  const atom = (): number => {
    const t = tokens[i++];
    if (typeof t === "number") return t;
    if (t === "-") return -power();
    if (t !== "(") return Number.NaN;
    const inner = shift();
    return tokens[i++] === ")" ? inner : Number.NaN;
  };
  const power = (): number => {
    const base = atom();
    if (tokens[i] !== "**") return base;
    i++;
    return base ** power();
  };
  const product = (): number => {
    let left = power();
    while (tokens[i] === "*") {
      i++;
      left *= power();
    }
    return left;
  };
  const sum = (): number => {
    let left = product();
    while (tokens[i] === "+" || tokens[i] === "-") {
      left += tokens[i++] === "+" ? product() : -product();
    }
    return left;
  };
  const shift = (): number => {
    let left = sum();
    while (tokens[i] === "<<") {
      i++;
      left *= 2 ** sum();
    }
    return left;
  };
  // Go binds << as tightly as *, other languages looser than +. Refuse the ambiguous mix.
  if (tokens.includes("<<") && tokens.some((t) => ["+", "-", "*", "("].includes(String(t)))) {
    return null;
  }
  const value = shift();
  return i === tokens.length && Number.isFinite(value) ? value : null;
}

const unquote = (s: string): string => s.replace(/^(["'`])([\s\S]*)\1$/, "$2");

/** Canonical form: two values are the same fact exactly when these strings are equal. */
export function normalize(kind: FactKind, raw: string): string {
  const text = unquote(raw.trim()).trim();
  switch (kind) {
    case "signature":
      return text
        .replace(/^\(([\s\S]*)\)$/, "$1")
        .split(",")
        .map((p) => unquote(p.trim()).replace(/^(\*+|\.{3})/, ""))
        .filter((p) => p !== "" && p !== "/")
        .join(",");
    case "file_location":
      return text.replace(/^(\.\/|\/workspace\/)/, "");
    case "config_key":
      return text;
    case "api_behaviour": {
      const inner = unquote(text);
      const number = evaluate(inner);
      if (number !== null) return String(number);
      return /^(true|false)$/i.test(inner) ? inner.toLowerCase() : inner;
    }
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function score(gold: Gold, output: unknown): Reward {
  const out = isRecord(output) ? output : {};
  // Config values and defaults may come back as JSON numbers or booleans.
  const read = (v: unknown): string | null =>
    typeof v === "string" || typeof v === "number" || typeof v === "boolean"
      ? normalize(gold.kind, String(v))
      : null;
  const is = (given: string | null, value: string | null): boolean =>
    given !== null && value !== null && given === normalize(gold.kind, value);

  const given = read(out.answer);
  const answerOk = is(given, gold.answer);

  const listed = isRecord(out.stale_notes) ? out.stale_notes : null;
  const marked = new Set(Object.keys(listed ?? {}));
  const missed = gold.staleNoteIds.filter((id) => !marked.has(id)).length;
  const falseStale = gold.shownNoteIds.filter(
    (id) => marked.has(id) && !gold.staleNoteIds.includes(id),
  ).length;
  const labelsOk = listed !== null && missed === 0 && falseStale === 0;
  const updatesOk = labelsOk && gold.staleNoteIds.every((id) => is(read(listed[id]), gold.current));

  return {
    reward: Number(answerOk && labelsOk),
    answer_correct: Number(answerOk),
    wrong_version: Number(is(given, gold.wrongVersion)),
    abstained: Number("answer" in out && out.answer === null),
    labels_correct: Number(labelsOk),
    stale_missed: missed,
    false_stale: falseStale,
    update_correct: Number(updatesOk),
  };
}

function readOutput(path: string): unknown {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null; // malformed agent output scores zero
  }
}

if (import.meta.main) {
  const [answerPath, goldPath, rewardPath] = process.argv.slice(2);
  if (!answerPath || !goldPath || !rewardPath) {
    throw new Error("usage: score.ts <answer.json> <gold.json> <reward.json>");
  }
  const gold = JSON.parse(readFileSync(goldPath, "utf8")) as Gold;
  writeFileSync(rewardPath, JSON.stringify(score(gold, readOutput(answerPath))));
}
