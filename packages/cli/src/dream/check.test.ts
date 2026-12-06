import { describe, expect, it } from "vitest";

import { checkOps, splitSentences } from "./check";
import type { DreamOp } from "./schema";
import type { Batch } from "./state";

const batch: Batch = {
  repo: "/work/app",
  messages: [
    {
      alias: "m1",
      id: "a-0",
      sessionId: "a",
      ingestSeq: 1,
      ts: null,
      role: "user",
      kind: "text",
      toolName: null,
      text: "Use --frozen-lockfile.",
    },
  ],
  sessions: [{ id: "a", harness: "claude", title: null, branch: null, startedAt: null }],
  toSeq: 1,
} as Batch;

const remember = (idx: number, title: string, content: string): DreamOp => ({
  op: "remember",
  idx,
  kind: "fix",
  title,
  content,
  evidence: ["m1"],
});
const answer = (value: unknown) => async () => JSON.stringify(value);

describe("splitSentences", () => {
  it("splits on sentence ends and newlines, not inside flags or paths", () => {
    expect(
      splitSentences("Run pnpm i --frozen-lockfile. It keeps v1.2 entries.\nSee a.ts"),
    ).toEqual(["Run pnpm i --frozen-lockfile.", "It keeps v1.2 entries.", "See a.ts"]);
  });
});

describe("checkOps", () => {
  const ops: DreamOp[] = [
    remember(0, "Use frozen lockfile", "Use --frozen-lockfile. This always fixes CI."),
    { op: "retract", idx: 1, id: "n1", reason: "obsolete", evidence: ["m1"] },
    remember(2, "Unsupported title", "Use --frozen-lockfile."),
    remember(3, "No verdict", "Use --frozen-lockfile."),
  ];

  it("keeps supported sentences, drops unsupported titles and unanswered notes, passes retracts", async () => {
    const result = await checkOps(
      answer({
        notes: [
          { note: 1, titleSupported: true, keep: [1, 7] },
          { note: 2, titleSupported: false, keep: [1] },
        ],
      }),
      ops,
      batch,
    );
    expect(result.ops.map((op) => op.idx)).toEqual([0, 1]);
    expect(result.ops[0]).toMatchObject({ content: "Use --frozen-lockfile." });
    expect(result).toMatchObject({ dropped: 2, trimmedSentences: 1 });
  });

  it("throws after two unusable responses", async () => {
    await expect(checkOps(async () => "nope", ops, batch)).rejects.toThrow(
      "invalid check response",
    );
  });

  it("makes no call when there is nothing to check", async () => {
    const only = [ops[1]!];
    const result = await checkOps(
      async () => {
        throw new Error("called");
      },
      only,
      batch,
    );
    expect(result.ops).toEqual(only);
  });
});
