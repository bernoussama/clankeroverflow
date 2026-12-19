import { describe, expect, it } from "vitest";

import { checkOps, missingSpecifics, splitSentences } from "./check";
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
  sessions: [{ id: "a", harness: "claude", title: null, branch: null, startedAt: null, cwd: null }],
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

  it("drops only the note whose verdict is malformed", async () => {
    const result = await checkOps(
      answer({
        notes: [
          { note: 1, titleSupported: true, keep: [1] },
          { note: 3, titleSupported: "yes", keep: [1] },
        ],
      }),
      [ops[0]!, ops[2]!, ops[3]!],
      batch,
    );
    expect(result.ops.map((op) => op.idx)).toEqual([0]);
    expect(result.dropped).toBe(2);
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

  it("with quotes, keeps only sentences whose quotes appear in the cited messages", async () => {
    const op = remember(0, "Use frozen lockfile", "Use --frozen-lockfile. It is faster.");
    const result = await checkOps(
      answer({
        notes: [
          {
            note: 1,
            titleSupported: true,
            keep: [
              { sentence: 1, quotes: ["use --frozen-lockfile"] },
              { sentence: 2, quotes: ["it is much faster"] },
            ],
          },
        ],
      }),
      [op],
      batch,
      { quotes: true },
    );
    expect(result.ops[0]).toMatchObject({ content: "Use --frozen-lockfile." });
    expect(result).toMatchObject({ trimmedSentences: 1, mechanical: 1 });
  });

  it("with specifics, drops sentences and titles naming details the messages lack", async () => {
    const ops = [
      remember(0, "Use frozen lockfile", "Use --frozen-lockfile. Pin pnpm 9.1 too."),
      remember(1, "Pin `pnpm@9`", "Use --frozen-lockfile."),
    ];
    const result = await checkOps(
      answer({
        notes: [
          { note: 1, titleSupported: true, keep: [1, 2] },
          { note: 2, titleSupported: true, keep: [1] },
        ],
      }),
      ops,
      batch,
      { specifics: true },
    );
    expect(result.ops).toEqual([{ ...ops[0], content: "Use --frozen-lockfile." }]);
    expect(result.dropped).toBe(1);
  });
});

describe("missingSpecifics", () => {
  it("finds versions, paths, flags and identifiers absent from the source", () => {
    const source = "ran `pnpm i --frozen-lockfile` in apps/web; see useSession()";
    expect(
      missingSpecifics(
        "Run `pnpm i --frozen-lockfile` in apps/web, e.g. via useSession(). Needs Node 22 and --force.",
        source,
      ),
    ).toEqual(["22", "--force"]);
  });
});
