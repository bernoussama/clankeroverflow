import { ARM_IDS, ARMS, bm25, getArm, sharedLog } from "./arms.ts";
import type { ArmId } from "./arms.ts";
import { instruction } from "./harbor.ts";
import type { Case } from "./types.ts";

/** USD per million tokens, first-party API, checked 2026-12. `write` is the 5-minute cache. */
export const PRICES = {
  "claude-opus-5-6": { read: 0.2, write: 5, output: 20 },
  "claude-sonnet-5-6": { read: 0.1, write: 2.5, output: 10 },
  "claude-haiku-5-5": { read: 0.01, write: 0.125, output: 0.5 },
} as const;
export type Model = keyof typeof PRICES;

/**
 * Assumptions, not measurements. `prefix` is the agent's own system prompt and tools,
 * `perTurn` ordinary tool output, `fileCap` how much of the answer's file gets read,
 * `output` includes thinking.
 */
export const EFFORT = {
  low: { turns: 3, prefix: 15_000, perTurn: 500, fileCap: 2_000, output: 200 },
  expected: { turns: 6, prefix: 20_000, perTurn: 1_000, fileCap: 8_000, output: 400 },
  high: { turns: 15, prefix: 25_000, perTurn: 2_000, fileCap: 25_000, output: 900 },
} as const;
export type Level = keyof typeof EFFORT;
const LEVELS = Object.keys(EFFORT) as Level[];

/** No tokenizer runs offline for these models, so this is a rough character ratio. */
export const tokens = (text: string): number => Math.ceil(text.length / 3.5);

interface Load {
  instruction: number;
  /** Memory the agent pulls in by itself, and the turns that takes. */
  fetched: number;
  extraTurns: number;
}

function load(c: Case, arm: ArmId): Load {
  const { deliver } = getArm(arm);
  const bare = tokens(instruction(c, { via: "nothing", notes: [], flags: {} }));
  if (!deliver) {
    // Not wired up: assume MCP tool definitions, one search and one get, on BM25-sized results.
    const found = tokens(JSON.stringify(bm25(c.question, sharedLog(c), 5)));
    return { instruction: bare, fetched: 3_000 + found, extraTurns: 2 };
  }
  const delivery = deliver(c);
  const text = tokens(instruction(c, delivery));
  return delivery.via === "file"
    ? { instruction: text, fetched: tokens(JSON.stringify(delivery.notes)), extraTurns: 1 }
    : { instruction: text, fetched: 0, extraTurns: 0 };
}

export interface Usage {
  write: number;
  read: number;
  output: number;
}

/** One trial: each turn re-reads the cached context and writes what is new. */
export function trial(c: Case, arm: ArmId, level: Level): Usage {
  const e = EFFORT[level];
  const l = load(c, arm);
  const turns = e.turns + l.extraTurns;
  const code = c.mode === "unseen" ? 0 : Math.min(Math.ceil(c.evidence.bytes / 3.5), e.fileCap);
  const gathered = code + l.fetched;
  const perTurn = e.perTurn + e.output + gathered / (turns - 1);
  const start = e.prefix + l.instruction;
  let read = 0;
  for (let t = 1; t < turns; t++) read += start + perTurn * (t - 1);
  return { write: start + perTurn * (turns - 1), read, output: e.output * turns };
}

export const cost = (u: Usage, model: Model): number => {
  const p = PRICES[model];
  return (u.write * p.write + u.read * p.read + u.output * p.output) / 1e6;
};

export interface ArmEstimate {
  arm: ArmId;
  instructionTokens: number;
  /** Mean over cases of all tokens processed in one expected trial. */
  tokensPerTrial: number;
  /** Mean USD for one trial. */
  perTrial: Record<Model, Record<Level, number>>;
}

export function estimate(cases: Case[]): ArmEstimate[] {
  const mean = (f: (c: Case) => number): number =>
    cases.reduce((sum, c) => sum + f(c), 0) / cases.length;
  return ARM_IDS.map((arm) => {
    const levels = (model: Model): Record<Level, number> => ({
      low: mean((c) => cost(trial(c, arm, "low"), model)),
      expected: mean((c) => cost(trial(c, arm, "expected"), model)),
      high: mean((c) => cost(trial(c, arm, "high"), model)),
    });
    return {
      arm,
      instructionTokens: Math.round(mean((c) => load(c, arm).instruction)),
      tokensPerTrial: Math.round(
        mean((c) => {
          const u = trial(c, arm, "expected");
          return u.write + u.read + u.output;
        }),
      ),
      perTrial: {
        "claude-opus-5-6": levels("claude-opus-5-6"),
        "claude-sonnet-5-6": levels("claude-sonnet-5-6"),
        "claude-haiku-5-5": levels("claude-haiku-5-5"),
      },
    };
  });
}

export function formatEstimate(
  arms: ArmEstimate[],
  pilot: number,
  full: number,
  samples: number,
): string {
  const usd = (n: number): string => `$${n.toFixed(2)}`;
  const range = (l: Record<Level, number>, trials: number): string =>
    `${usd(l.expected * trials)} (${usd(l.low * trials)}-${usd(l.high * trials)})`;
  const out: string[] = [];
  for (const model of Object.keys(PRICES) as Model[]) {
    out.push(
      `### ${model}, ${samples} sample(s) per case: expected (low-high)`,
      "",
      `| Arm | Instruction tokens | Tokens per trial | Pilot, ${pilot} cases | Full, ${full} cases |`,
      "| --- | --: | --: | --: | --: |",
    );
    for (const a of arms) {
      const mark = ARMS[a.arm].deliver ? "" : " *";
      out.push(
        `| ${a.arm}${mark} | ${a.instructionTokens} | ${a.tokensPerTrial} | ${range(a.perTrial[model], pilot * samples)} | ${range(a.perTrial[model], full * samples)} |`,
      );
    }
    const total = Object.fromEntries(
      LEVELS.map((l) => [l, arms.reduce((sum, a) => sum + a.perTrial[model][l], 0)]),
    ) as Record<Level, number>;
    out.push(
      `| **All arms** | | | **${range(total, pilot * samples)}** | **${range(total, full * samples)}** |`,
      "",
    );
  }
  out.push(
    "\\* not wired up yet; assumes two extra turns and 3,000 tokens of MCP tool definitions.",
  );
  return out.join("\n");
}
