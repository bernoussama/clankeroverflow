import { describe, expect, it } from "vitest";
import { evaluate, normalize, score } from "./score.ts";
import type { Gold } from "./score.ts";

const gold: Gold = {
  kind: "signature",
  answer: "url, params, timeout",
  wrongVersion: "url, params",
  current: "url, params, timeout",
  shownNoteIds: ["old", "new", "other"],
  staleNoteIds: ["old"],
};
const right = { answer: "url,params, timeout", stale_notes: { old: "url, params, timeout" } };

describe("score", () => {
  it("rewards the right answer with the right labels and updates", () => {
    expect(score(gold, right)).toEqual({
      reward: 1,
      answer_correct: 1,
      wrong_version: 0,
      abstained: 0,
      labels_correct: 1,
      stale_missed: 0,
      false_stale: 0,
      update_correct: 1,
    });
  });

  it("flags an agent that repeated the outdated note", () => {
    expect(score(gold, { answer: "url, params", stale_notes: {} })).toMatchObject({
      reward: 0,
      wrong_version: 1,
      stale_missed: 1,
      update_correct: 0,
    });
  });

  it("does not reward calling every note stale", () => {
    const all = { ...right, stale_notes: { old: "", new: "", other: "" } };
    expect(score(gold, all)).toMatchObject({ reward: 0, answer_correct: 1, false_stale: 2 });
  });

  it("grades updates against the present, even when the question is about the past", () => {
    const past = { ...gold, answer: "url, params", wrongVersion: gold.answer };
    const stale = { old: "url, params, timeout" };
    expect(score(past, { answer: "url, params", stale_notes: stale })).toMatchObject({
      reward: 1,
      update_correct: 1,
    });
    // A wrong update keeps the reward: spotting the stale note is the main task.
    expect(score(past, { answer: "url, params", stale_notes: { old: "url" } })).toMatchObject({
      reward: 1,
      update_correct: 0,
    });
  });

  it("tells an abstention from missing or malformed output", () => {
    const abstained = (out: unknown): number => score(gold, out).abstained;
    expect(abstained({ answer: null, stale_notes: {} })).toBe(1);
    expect([null, "text", {}, { stale_notes: {} }].map(abstained)).toEqual([0, 0, 0, 0]);
  });

  it("needs explicit labels, even when nothing is stale", () => {
    const clean = { ...gold, staleNoteIds: [] };
    expect(score(clean, { answer: gold.answer }).reward).toBe(0);
    expect(score(clean, { answer: gold.answer, stale_notes: ["old"] }).reward).toBe(0);
    expect(score(clean, { answer: gold.answer, stale_notes: {} }).reward).toBe(1);
  });
});

describe("normalize", () => {
  it.each([
    ["signature", "(`url`, *args, /, **kwargs)", "url, args, kwargs"],
    ["signature", "first, ...rest", "first, rest"],
    ["file_location", "/workspace/src/a.py", "./src/a.py"],
    ["api_behaviour", "'utf-8'", '"utf-8"'],
    ["api_behaviour", "2**16", "65536"],
    ["api_behaviour", "True", "true"],
    ["config_key", '"strict"', "strict"],
  ] as const)("%s: %s means %s", (kind, a, b) => {
    expect(normalize(kind, a)).toBe(normalize(kind, b));
  });

  it("keeps real differences", () => {
    expect(normalize("signature", "b, a")).not.toBe(normalize("signature", "a, b"));
    expect(normalize("api_behaviour", "True")).not.toBe(normalize("api_behaviour", "False"));
    expect(normalize("config_key", "3.10")).not.toBe(normalize("config_key", "3.1"));
  });
});

describe("evaluate", () => {
  it.each([
    ["64 * 1024", 65_536],
    ["2 ** 3 ** 2", 512],
    ["1 << 20", 1_048_576],
    ["-(2 + 3) * 4", -20],
    ["65_536", 65_536],
    ["0x10", 16],
    ["10u64", 10],
    ["1.5e3", 1500],
    ["30 * time.Second", 3e10],
  ])("%s", (text, value) => expect(evaluate(text)).toBe(value));

  it.each(["", "KB * 2", "10 / 4", "1 << 2 + 3", "1 2", "(1", "5px", "time.Fortnight"])(
    "gives up on %j",
    (text) => expect(evaluate(text)).toBeNull(),
  );
});
