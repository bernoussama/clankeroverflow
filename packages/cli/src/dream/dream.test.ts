import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LocalKnowledgeBackend } from "../mcp/knowledge";
import { ingestParsed, openSessionsDb, type SessionsDb } from "../sessions/store";
import { renderIndex } from "./index-file";
import { listPersonalNotes } from "./notes";
import { dreamWorkDir, INDEX_MAX_BYTES, INDEX_MAX_LINES, memoryIndexPath, personalKnowledgeDbPath } from "./paths";
import { runDream } from "./run";
import type { DreamRunner } from "./runners";
import { parseDreamOutput } from "./schema";
import { ensureDreamState, getDreamState, nextBatch, pendingRepos } from "./state";
import { detectOnBattery, shouldDream } from "./trigger";

let home: string;
let db: SessionsDb;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "clanker-dream-"));
  db = openSessionsDb(":memory:");
  ensureDreamState(db);
});
afterEach(() => {
  db.close();
  rmSync(home, { recursive: true, force: true });
});

/** Insert one session with `texts` as assistant messages (ids `<native>-<i>`). */
function addSession(native: string, repo: string | null, texts: string[], cwd = "/work/app") {
  ingestParsed(db, {
    path: `/t/${native}.jsonl`,
    inode: 1,
    offset: 0,
    lines: texts.length,
    harness: "claude",
    repo,
    result: {
      meta: { nativeId: native, cwd, title: `title ${native}` },
      messages: texts.map((text, i) => ({
        id: `${native}-${i}`,
        ts: null,
        role: "assistant" as const,
        kind: "text" as const,
        toolName: null,
        text,
      })),
    },
  });
}

const REPO = "/work/app";
const options = (runner: DreamRunner, extra: Partial<Parameters<typeof runDream>[0]> = {}) => ({
  home,
  db,
  runner,
  personalDbPath: personalKnowledgeDbPath(home),
  openBackend: () => new LocalKnowledgeBackend({ dbPath: personalKnowledgeDbPath(home) }),
  provenance: { agent: "test", model: "fake" },
  ...extra,
});
const remember = (title: string, content: string, evidence = ["m1"]) => ({
  op: "remember",
  id: null,
  kind: "fix",
  title,
  content,
  reason: null,
  evidence,
});
const respond = (value: unknown): DreamRunner => async () => JSON.stringify(value);

describe("batch selection", () => {
  it("takes an oldest-first prefix within the budget and groups by session", () => {
    addSession("a", REPO, ["x".repeat(100), "y".repeat(100)]);
    addSession("b", REPO, ["z".repeat(100)]);
    const batch = nextBatch(db, REPO, 0, dreamWorkDir(home), 300)!;
    expect(batch.messages.map((m) => m.id)).toEqual(["a-0", "a-1"]);
    expect(batch.messages.map((m) => m.alias)).toEqual(["m1", "m2"]);
    const rest = nextBatch(db, REPO, batch.toSeq, dreamWorkDir(home), 300)!;
    expect(rest.messages.map((m) => m.id)).toEqual(["b-0"]);
    expect(nextBatch(db, REPO, rest.toSeq, dreamWorkDir(home))).toBeNull();
  });

  it("always takes at least one message, clipping oversized text", () => {
    addSession("a", REPO, ["q".repeat(50_000)]);
    const batch = nextBatch(db, REPO, 0, dreamWorkDir(home), 10)!;
    expect(batch.messages).toHaveLength(1);
    expect(batch.messages[0]!.text.length).toBeLessThan(2_100);
  });

  it("skips null repos and sessions run from the dream work dir", () => {
    addSession("a", null, ["no repo"]);
    addSession("b", REPO, ["from dream"], join(dreamWorkDir(home), "sub"));
    addSession("c", REPO, ["real"]);
    expect(pendingRepos(db, dreamWorkDir(home))).toEqual([{ repo: REPO, newMessages: 1, lastRunAt: null }]);
    expect(nextBatch(db, REPO, 0, dreamWorkDir(home))!.messages.map((m) => m.id)).toEqual(["c-0"]);
  });
});

describe("parseDreamOutput", () => {
  const known = { messages: new Set(["m1", "m2"]), notes: new Set(["n1"]) };
  const raw = (ops: unknown[], index: unknown[] = []) => JSON.stringify({ ops, index });

  it("rejects ops citing unknown messages or notes, and bad index refs", () => {
    const out = parseDreamOutput(
      raw(
        [
          remember("ok", "body"),
          remember("bad", "body", ["m9"]),
          { ...remember("", ""), op: "retract", id: "n7", reason: "x" },
          { ...remember("", ""), op: "revise", id: "n1", content: "new", reason: "r", evidence: ["m2"] },
        ],
        [
          { text: "fine", noteRef: "op0" },
          { text: "to rejected op", noteRef: "op1" },
          { text: "existing", noteRef: "n1" },
          { text: "ghost", noteRef: "n5" },
        ],
      ),
      known,
    );
    expect(out.ops.map((o) => `${o.op}:${o.idx}`)).toEqual(["remember:0", "revise:3"]);
    expect(out.index.map((e) => e.noteRef)).toEqual(["op0", "n1"]);
    expect(out.rejected).toHaveLength(4);
  });

  it("accepts fenced JSON and throws on garbage", () => {
    expect(parseDreamOutput("```json\n" + raw([]) + "\n```", known).ops).toEqual([]);
    expect(() => parseDreamOutput("not json", known)).toThrow();
    expect(() => parseDreamOutput('{"ops": 3}', known)).toThrow();
  });
});

describe("runDream", () => {
  it("applies ops with ledger evidence, advances the watermark and writes the index", async () => {
    addSession("a", REPO, ["pnpm test needs --frozen-lockfile in CI", "ok"]);
    const report = await runDream(
      options(
        respond({
          ops: [remember("Use frozen lockfile", "CI installs must use pnpm install --frozen-lockfile.")],
          index: [{ text: "CI installs use a frozen lockfile.", noteRef: "op0" }],
        }),
      ),
    );
    expect(report.error).toBeNull();
    expect(report.batches[0]!.counts.remembered).toBe(1);
    expect(getDreamState(db, REPO).lastIngestSeq).toBe(2);

    const [note] = listPersonalNotes(personalKnowledgeDbPath(home), REPO);
    expect(note!.title).toBe("Use frozen lockfile");
    const index = readFileSync(memoryIndexPath(home, REPO, "personal"), "utf8");
    expect(index).toBe(`- CI installs use a frozen lockfile. (mem:${note!.id})\n`);

    const backend = new LocalKnowledgeBackend({ dbPath: personalKnowledgeDbPath(home) });
    try {
      const detail = await backend.get(note!.id);
      expect(detail.item.status).toBe("provisional");
      expect(JSON.stringify(detail.evidence)).toContain("dream:a-0");
    } finally {
      backend.close();
    }
  });

  it("revises and retracts existing notes", async () => {
    addSession("a", REPO, ["one", "two"]);
    await runDream(options(respond({ ops: [remember("Note A", "first"), remember("Note B", "second", ["m2"])], index: [] })));
    addSession("b", REPO, ["three"]);
    const notes = listPersonalNotes(personalKnowledgeDbPath(home), REPO);
    const alias = (title: string) => notes.find((n) => n.title === title)!.alias;
    const report = await runDream(
      options(
        respond({
          ops: [
            { op: "revise", id: alias("Note A"), kind: null, title: null, content: "first, corrected", reason: "r", evidence: ["m1"] },
            { op: "retract", id: alias("Note B"), kind: null, title: null, content: null, reason: "wrong", evidence: ["m1"] },
          ],
          index: [],
        }),
      ),
    );
    expect(report.batches[0]!.counts).toMatchObject({ revised: 1, retracted: 1, failed: 0 });
    expect(listPersonalNotes(personalKnowledgeDbPath(home), REPO).map((n) => [n.title, n.content])).toEqual([
      ["Note A", "first, corrected"],
    ]);
  });

  it("skips ops that fail the deny-list and counts them", async () => {
    addSession("a", REPO, ["hello"]);
    const report = await runDream(
      options(
        respond({
          ops: [
            remember("Leaky", "set the api_key = abcdef123456 before running"),
            remember("Clean", "Run the migration before the seed script."),
          ],
          index: [{ text: "token = abc12345678", noteRef: "op0" }],
        }),
      ),
    );
    expect(report.batches[0]!.counts).toMatchObject({ remembered: 1, denied: 1, failed: 0 });
    expect(listPersonalNotes(personalKnowledgeDbPath(home), REPO).map((n) => n.title)).toEqual(["Clean"]);
  });

  it("does not advance the watermark when the model fails, and resumes after batch 1", async () => {
    addSession("a", REPO, ["a".repeat(500)]);
    addSession("b", REPO, ["b".repeat(500)]);
    let calls = 0;
    const flaky: DreamRunner = async () => {
      calls += 1;
      if (calls > 1) throw new Error("boom");
      return JSON.stringify({ ops: [], index: [] });
    };
    const report = await runDream(options(flaky, { budgetChars: 600 }));
    expect(report.error).toContain("invalid dream response");
    expect(report.batches).toHaveLength(1);
    expect(getDreamState(db, REPO).lastIngestSeq).toBe(1);

    const resumed = await runDream(options(respond({ ops: [], index: [] }), { budgetChars: 600 }));
    expect(resumed.batches).toHaveLength(1);
    expect(getDreamState(db, REPO).lastIngestSeq).toBe(2);
  });

  it("retries once on invalid JSON", async () => {
    addSession("a", REPO, ["hello"]);
    const answers = ["oops", JSON.stringify({ ops: [], index: [] })];
    const report = await runDream(options(async () => answers.shift()!));
    expect(report.error).toBeNull();
    expect(getDreamState(db, REPO).lastIngestSeq).toBe(1);
  });

  it("replaying a batch after a crash reuses the note instead of duplicating it", async () => {
    addSession("a", REPO, ["hello"]);
    const answer = respond({ ops: [remember("Same", "body")], index: [] });
    await runDream(options(answer));
    db.prepare("DELETE FROM dream_state").run();
    const report = await runDream(options(answer));
    expect(report.batches[0]!.counts).toMatchObject({ remembered: 0, duplicates: 1 });
    expect(listPersonalNotes(personalKnowledgeDbPath(home), REPO)).toHaveLength(1);
  });

  it("dry run writes nothing and leaves the watermark", async () => {
    addSession("a", REPO, ["hello"]);
    const report = await runDream(
      options(respond({ ops: [remember("Dry", "body")], index: [] }), { dryRun: true }),
    );
    expect(report.batches[0]!.output.ops).toHaveLength(1);
    expect(getDreamState(db, REPO).lastIngestSeq).toBe(0);
    expect(listPersonalNotes(personalKnowledgeDbPath(home), REPO)).toEqual([]);
  });
});

describe("renderIndex", () => {
  it("formats lines with note ids and drops blanks, duplicates and unsafe text", () => {
    const { content, dropped } = renderIndex([
      { text: "Use  pnpm\nonly.", noteId: "a" },
      { text: "Use pnpm only.", noteId: "b" },
      { text: "", noteId: "c" },
      { text: "password = hunter22222", noteId: "d" },
    ]);
    expect(content).toBe("- Use pnpm only. (mem:a)\n");
    expect(dropped).toBe(3);
  });

  it("caps lines and bytes", () => {
    const many = Array.from({ length: INDEX_MAX_LINES + 50 }, (_, i) => ({ text: `rule ${i}`, noteId: `id${i}` }));
    expect(renderIndex(many).content.trimEnd().split("\n")).toHaveLength(INDEX_MAX_LINES);
    const long = Array.from({ length: 150 }, (_, i) => ({ text: `${i} ${"w".repeat(290)}`, noteId: `id${i}` }));
    expect(Buffer.byteLength(renderIndex(long).content)).toBeLessThanOrEqual(INDEX_MAX_BYTES);
  });
});

describe("shouldDream", () => {
  const base = { newMessages: 300, lastRunAt: null, onBattery: false, manual: false };
  const now = new Date("2026-01-02T00:00:00Z");

  it("needs enough new messages", () => {
    expect(shouldDream({ ...base, newMessages: 199, now }).run).toBe(false);
    expect(shouldDream({ ...base, newMessages: 200, now }).run).toBe(true);
  });
  it("waits out the interval", () => {
    expect(shouldDream({ ...base, lastRunAt: "2026-01-01T20:00:00Z", now }).run).toBe(false);
    expect(shouldDream({ ...base, lastRunAt: "2026-01-01T17:00:00Z", now }).run).toBe(true);
  });
  it("skips on battery", () => {
    expect(shouldDream({ ...base, onBattery: true, now }).run).toBe(false);
  });
  it("manual ignores interval, battery and threshold but needs something new", () => {
    const manual = { ...base, manual: true, newMessages: 3, onBattery: true, lastRunAt: now.toISOString(), now };
    expect(shouldDream(manual).run).toBe(true);
    expect(shouldDream({ ...manual, newMessages: 0 }).run).toBe(false);
  });
});

describe("detectOnBattery", () => {
  function supply(name: string, type: string, online?: string) {
    const dir = join(home, "ps", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "type"), `${type}\n`);
    if (online !== undefined) writeFileSync(join(dir, "online"), `${online}\n`);
  }
  it("is true only when a Mains supply exists and none is online", () => {
    supply("BAT0", "Battery");
    supply("AC", "Mains", "0");
    expect(detectOnBattery("linux", join(home, "ps"))).toBe(true);
    supply("AC", "Mains", "1");
    expect(detectOnBattery("linux", join(home, "ps"))).toBe(false);
  });
  it("treats a machine without Mains as plugged in", () => {
    supply("BAT0", "Battery");
    expect(detectOnBattery("linux", join(home, "ps"))).toBe(false);
  });
  it("reads pmset on macOS", () => {
    expect(detectOnBattery("darwin", "", () => "Now drawing from 'Battery Power'")).toBe(true);
    expect(detectOnBattery("darwin", "", () => "Now drawing from 'AC Power'")).toBe(false);
  });
});
