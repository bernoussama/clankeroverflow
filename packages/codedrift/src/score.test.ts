import { describe, expect, it } from "vitest";
import { normalize, score } from "./score.ts";
import type { Gold } from "./score.ts";

const gold: Gold = {
  kind: "signature",
  answer: "url, params, timeout",
  staleAnswer: "url, params",
  shownNoteIds: ["old", "new", "other"],
  staleNoteIds: ["old"],
};

describe("score", () => {
  it("rewards the right answer with the right labels", () => {
    expect(score(gold, { answer: "url,params, timeout", stale_note_ids: ["old"] })).toMatchObject({
      reward: 1,
      answered_stale: 0,
    });
  });

  it("flags an agent that repeated the outdated note", () => {
    expect(score(gold, { answer: "url, params", stale_note_ids: [] })).toEqual({
      reward: 0,
      answer_correct: 0,
      answered_stale: 1,
      labels_correct: 0,
      stale_missed: 1,
      false_stale: 0,
    });
  });

  it("does not reward calling every note stale", () => {
    const out = { answer: gold.answer, stale_note_ids: ["old", "new", "other"] };
    expect(score(gold, out)).toMatchObject({ reward: 0, answer_correct: 1, false_stale: 2 });
  });

  it("fails missing, malformed and label-free output, even when nothing is stale", () => {
    const clean = { ...gold, staleNoteIds: [] };
    expect(score(clean, null).reward).toBe(0);
    expect(score(clean, "text").reward).toBe(0);
    expect(score(clean, { answer: gold.answer }).reward).toBe(0);
    expect(score(clean, { answer: gold.answer, stale_note_ids: [] }).reward).toBe(1);
  });
});

describe("normalize", () => {
  it.each([
    ["signature", "(`url`, *args, /, **kwargs)", "url, args, kwargs"],
    ["file_location", "/workspace/src/a.py", "./src/a.py"],
    ["api_behaviour", "'utf-8'", '"utf-8"'],
    ["config_key", '"strict"', "strict"],
  ] as const)("%s ignores formatting", (kind, a, b) => {
    expect(normalize(kind, a)).toBe(normalize(kind, b));
  });

  it("keeps real differences", () => {
    expect(normalize("signature", "b, a")).not.toBe(normalize("signature", "a, b"));
    expect(normalize("api_behaviour", "True")).not.toBe(normalize("api_behaviour", "False"));
  });
});
