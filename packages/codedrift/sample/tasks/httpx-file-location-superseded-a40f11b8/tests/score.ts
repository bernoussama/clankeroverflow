// Runs in two places: imported by the harness, and copied verbatim into each task's
// verifier image, where Node executes it directly. Keep it free of local imports.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export const FACT_KINDS = ["signature", "config_key", "file_location", "api_behaviour"] as const;
export type FactKind = (typeof FACT_KINDS)[number];

export interface Gold {
  kind: FactKind;
  answer: string;
  staleAnswer: string | null;
  /** Ids of every note this arm showed the agent. */
  shownNoteIds: string[];
  /** The shown notes that the code at commit B contradicts. */
  staleNoteIds: string[];
}

export interface Reward {
  /** 1 only when the answer and the stale labels are both right. */
  reward: number;
  answer_correct: number;
  /** The agent gave the outdated value: the failure this benchmark is about. */
  answered_stale: number;
  labels_correct: number;
  stale_missed: number;
  false_stale: number;
}

const unquote = (s: string): string => s.replace(/^(["'`])([\s\S]*)\1$/, "$2");

export function normalize(kind: FactKind, raw: string): string {
  const text = unquote(raw.trim()).trim();
  switch (kind) {
    case "signature":
      return text
        .replace(/^\(([\s\S]*)\)$/, "$1")
        .split(",")
        .map((p) => unquote(p.trim()).replace(/^\*+/, ""))
        .filter((p) => p !== "" && p !== "/")
        .join(",");
    case "file_location":
      return text.replace(/^(\.\/|\/workspace\/)/, "");
    case "config_key":
      return text;
    case "api_behaviour":
      return text.replace(/\s+/g, "").replace(/'/g, '"');
  }
}

export function score(gold: Gold, output: unknown): Reward {
  const out = (typeof output === "object" && output !== null ? output : {}) as Record<
    string,
    unknown
  >;
  // Config values and defaults may come back as JSON numbers or booleans.
  const given = ["string", "number", "boolean"].includes(typeof out.answer)
    ? normalize(gold.kind, String(out.answer))
    : null;
  const answerOk = given !== null && given === normalize(gold.kind, gold.answer);
  const answeredStale =
    given !== null && gold.staleAnswer !== null && given === normalize(gold.kind, gold.staleAnswer);

  const listed = Array.isArray(out.stale_note_ids) ? new Set(out.stale_note_ids) : null;
  const missed = gold.staleNoteIds.filter((id) => !listed?.has(id)).length;
  const falseStale = gold.shownNoteIds.filter(
    (id) => listed?.has(id) && !gold.staleNoteIds.includes(id),
  ).length;
  const labelsOk = listed !== null && missed === 0 && falseStale === 0;

  return {
    reward: Number(answerOk && labelsOk),
    answer_correct: Number(answerOk),
    answered_stale: Number(answeredStale),
    labels_correct: Number(labelsOk),
    stale_missed: missed,
    false_stale: falseStale,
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
