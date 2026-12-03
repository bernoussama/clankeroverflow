import { describe, expect, it } from "vitest";

import { ingestParsed, openSessionsDb } from "../sessions/store";
import type { ParsedMessage } from "../sessions/types";
import { evaluateRecall, renderRecallTable } from "./session-recall";

const REPO = "/r/app";

function seed(
  db: ReturnType<typeof openSessionsDb>,
  nativeId: string,
  texts: string[],
  repo = REPO,
) {
  const messages: ParsedMessage[] = texts.map((text, i) => ({
    id: `${nativeId}:${i}`,
    ts: null,
    role: "assistant",
    kind: "text",
    toolName: null,
    text,
  }));
  ingestParsed(db, {
    harness: "claude",
    repo,
    path: `/t/${nativeId}.jsonl`,
    inode: 1,
    offset: 1,
    lines: texts.length,
    result: { meta: { nativeId }, messages },
  });
}

describe("evaluateRecall", () => {
  it("scores hits, misses, rank, and page-window misses", () => {
    const db = openSessionsDb(":memory:");
    // "long": the gold message is far from the search hit, so the 40-message page misses it.
    const filler = Array.from({ length: 100 }, (_, i) => `filler ${i}`);
    seed(db, "long", [
      "zebra stripes here",
      ...filler,
      "the real answer is gold",
    ]);
    seed(db, "a", ["pineapple decision made"]);
    seed(db, "b", ["pineapple pizza"]);
    seed(db, "other-repo", ["walrus"], "/r/other");

    const report = evaluateRecall(
      db,
      [
        {
          id: "q1",
          sessionId: "claude:a",
          repo: REPO,
          goldMessageIds: ["a:0"],
        },
        {
          id: "q2",
          sessionId: "claude:b",
          repo: REPO,
          goldMessageIds: ["b:0"],
        },
        {
          id: "q3",
          sessionId: "claude:long",
          repo: REPO,
          goldMessageIds: ["long:101"],
        },
        {
          id: "q4",
          sessionId: "claude:other-repo",
          repo: REPO,
          goldMessageIds: ["other-repo:0"],
        },
        {
          id: "q5",
          sessionId: "claude:a",
          repo: REPO,
          goldMessageIds: ["a:0"],
        },
      ],
      {
        q1: ["decision"],
        q2: ["nomatch", "pineapple pizza"],
        q3: ["zebra"],
        q4: ["walrus"],
        // q5 has no queries
      },
    );

    const byId = Object.fromEntries(report.results.map((r) => [r.id, r]));
    expect(byId.q1).toMatchObject({
      firstQueryHit: true,
      anyQueryHit: true,
      rank: 1,
    });
    expect(byId.q2).toMatchObject({
      firstQueryHit: false,
      anyQueryHit: true,
      rank: 1,
    });
    expect(byId.q3).toMatchObject({ anyQueryHit: false, rank: 1 });
    expect(byId.q4).toMatchObject({ anyQueryHit: false, rank: null });
    expect(byId.q5).toMatchObject({ anyQueryHit: false, rank: null });
    expect(report).toMatchObject({ total: 5, strict: 1, any: 2 });
    expect(report.mrr).toBeCloseTo(3 / 5);
    expect(report.mrrFirstQuery).toBeCloseTo(2 / 5);
    expect(renderRecallTable(report)).toContain("strict 1/5  any 2/5");
  });

  it("ranks the gold session by its position in the results", () => {
    const db = openSessionsDb(":memory:");
    seed(db, "first", ["kiwi kiwi kiwi"]);
    seed(db, "second", [
      "kiwi and a lot of other unrelated words to dilute bm25",
    ]);
    const report = evaluateRecall(
      db,
      [
        {
          id: "q1",
          sessionId: "claude:second",
          repo: REPO,
          goldMessageIds: ["second:0"],
        },
      ],
      { q1: ["kiwi"] },
    );
    expect(report.results[0]).toMatchObject({ rank: 2, firstQueryHit: true });
    expect(report.mrr).toBeCloseTo(0.5);
  });
});
