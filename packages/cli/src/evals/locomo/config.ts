/**
 * Everything that could be tuned, frozen at the settings of the LongMemEval
 * "fair" run (377/500). LoCoMo is held out: none of this may change in response
 * to a LoCoMo score. `guard.ts` enforces that by hashing this directory.
 */
export const FROZEN = {
  /** ClankerOverflow commit under test. */
  clankerCommit: "75443b260e5fd36b17dd46b776b423433e23284c",
  answerModel: "gpt-4.1-mini",
  judgeModel: "gpt-4o-mini",
  temperature: 0,
  answerMaxTokens: 1000,
  concurrency: 4,
  /** Sessions (or Mem0 memories) retrieved per question. */
  searchLimit: 30,
  /** The best sessions get a full window, the next ones only their best lines. */
  fullSessions: 10,
  fullMessages: 12,
  fullMatches: 5,
  tailSessions: 20,
  tailMessages: 3,
  tailChars: 1500,
  messageChars: 2000,
  contextChars: 360_000,
} as const;

/** Third-party files, downloaded on demand and never committed (LoCoMo is CC BY-NC 4.0). */
const LOCOMO_RAW =
  "https://raw.githubusercontent.com/snap-research/locomo/3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376";

export const PINS = {
  dataset: {
    file: "locomo10.json",
    url: `${LOCOMO_RAW}/data/locomo10.json`,
    sha256: "79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4",
  },
  scorer: {
    file: "evaluation.py",
    url: `${LOCOMO_RAW}/task_eval/evaluation.py`,
    sha256: "8e3be5d57ff2ff9ec5cd05939592f468c5f3f1fd95d13e431932bdf6bf0fd6fd",
  },
} as const;

export type Pin = { file: string; url: string; sha256: string };

/** USD per 1M tokens, OpenAI list prices read 2026-12-22, before cache discounts. */
export const PRICES: Record<string, { input: number; output: number }> = {
  "gpt-4.1-mini": { input: 0.4, output: 1.6 },
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-6-luna": { input: 0.1, output: 0.5 },
  "gpt-6.1-terra": { input: 1, output: 5 },
};

export const ARMS = ["nomemory", "bm25", "clanker", "mem0"] as const;
export type ArmName = (typeof ARMS)[number];
