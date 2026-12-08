import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  renameSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { capture } from "./capture";
import { readSession, searchSessions } from "./search";
import { openSessionsDb, type SessionsDb } from "./store";
import type { LineParser, ParsedMessage } from "./types";

/**
 * Fake transcript format, one line each:
 *   meta <json>          -> session meta (nativeId, cwd, title, ...)
 *   <id> <text...>       -> an assistant text message
 * Message ids are `${fileId}:${lineNumber}` so line numbering mistakes show up as duplicates.
 */
const fakeParser: LineParser = ({ fileId, firstLineNumber, lines }) => {
  let meta = {};
  const messages: ParsedMessage[] = [];
  lines.forEach((line, i) => {
    if (line.startsWith("meta ")) {
      meta = { ...meta, ...JSON.parse(line.slice(5)) };
    } else if (line.trim()) {
      messages.push({
        id: `${fileId}:${firstLineNumber + i}`,
        ts: `2026-01-01T00:00:${String(firstLineNumber + i).padStart(2, "0")}Z`,
        role: "assistant",
        kind: "text",
        toolName: null,
        text: line,
      });
    }
  });
  return { meta, messages };
};

let dir: string;
let db: SessionsDb;
let claudeRoot: string;

const lockPath = () => join(dir, "capture.lock");
const run = (extra: { ignoreCwds?: string[] } = {}) =>
  capture({
    db,
    parsers: { claude: fakeParser, codex: fakeParser },
    roots: { claude: claudeRoot },
    ignoreCwds: extra.ignoreCwds ?? [],
    lockPath: lockPath(),
  });
const transcript = (name: string, project = "proj") => {
  mkdirSync(join(claudeRoot, project), { recursive: true });
  return join(claudeRoot, project, name);
};
const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
const meta = (m: object) => `meta ${JSON.stringify(m)}\n`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sessions-"));
  claudeRoot = join(dir, "claude");
  db = openSessionsDb(join(dir, "sessions.db"));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("capture", () => {
  it("reads incrementally and numbers resumed lines correctly", () => {
    const file = transcript("a.jsonl");
    writeFileSync(file, meta({ nativeId: "a" }) + "one\ntwo\n");
    expect(run().newMessages).toBe(2);
    appendFileSync(file, "three\n");
    expect(run().newMessages).toBe(1);
    expect(run().newMessages).toBe(0);
    expect(count("SELECT COUNT(*) n FROM message")).toBe(3);
    expect(count("SELECT COUNT(*) n FROM message WHERE id LIKE '%:4'")).toBe(1);
  });

  it("keeps a partial trailing line for the next run", () => {
    const file = transcript("a.jsonl");
    writeFileSync(file, meta({ nativeId: "a" }) + "one\ntw");
    expect(run().newMessages).toBe(1);
    appendFileSync(file, "o\n");
    expect(run().newMessages).toBe(1);
    const texts = db.prepare("SELECT text FROM message ORDER BY ingest_seq").all();
    expect(texts).toEqual([{ text: "one" }, { text: "two" }]);
  });

  it("decodes a multi-byte character split across reads", () => {
    const file = transcript("a.jsonl");
    const bytes = Buffer.from("héllo 日本\n");
    const cut = bytes.indexOf(0xe6) + 1; // inside the first byte sequence of 日
    writeFileSync(file, meta({ nativeId: "a" }));
    appendFileSync(file, bytes.subarray(0, cut));
    expect(run().newMessages).toBe(0);
    appendFileSync(file, bytes.subarray(cut));
    expect(run().newMessages).toBe(1);
    expect(db.prepare("SELECT text FROM message").get()).toEqual({ text: "héllo 日本" });
  });

  it("re-reads after truncate-and-regrow without duplicates", () => {
    const file = transcript("a.jsonl");
    writeFileSync(file, meta({ nativeId: "a" }) + "one\ntwo\nthree\n");
    run();
    writeFileSync(file, meta({ nativeId: "a" }) + "one\n");
    expect(run().newMessages).toBe(0);
    appendFileSync(file, "two\nthree\nfour\nfive\n");
    expect(run().newMessages).toBe(2);
    expect(count("SELECT COUNT(*) n FROM message")).toBe(5);
  });

  it("re-reads when the inode changes without duplicates", () => {
    const file = transcript("a.jsonl");
    writeFileSync(file, meta({ nativeId: "a" }) + "one\ntwo\n");
    run();
    const replacement = join(dir, "replacement");
    writeFileSync(replacement, meta({ nativeId: "a" }) + "one\ntwo\nthree\n");
    renameSync(replacement, file);
    expect(run().newMessages).toBe(1);
    expect(count("SELECT COUNT(*) n FROM message")).toBe(3);
  });

  it("blocks a concurrent capture via the lock and recovers a stale lock", () => {
    const file = transcript("a.jsonl");
    writeFileSync(file, meta({ nativeId: "a" }) + "one\n");
    writeFileSync(lockPath(), "123");
    expect(run()).toMatchObject({ locked: true, newMessages: 0 });
    expect(count("SELECT COUNT(*) n FROM message")).toBe(0);

    const old = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(lockPath(), old, old);
    expect(run()).toMatchObject({ locked: false, newMessages: 1 });
  });

  it("writes its PID, refreshes nothing it does not own, and only releases its own lock", () => {
    const file = transcript("a.jsonl");
    writeFileSync(file, meta({ nativeId: "a" }) + "one\n");
    const parser: LineParser = (input) => {
      // Simulate another process reclaiming the lock mid-run.
      expect(readFileSync(lockPath(), "utf8")).toBe(String(process.pid));
      writeFileSync(lockPath(), "999999");
      return fakeParser(input);
    };
    capture({
      db,
      parsers: { claude: parser, codex: parser },
      roots: { claude: join(dir, "claude") },
      ignoreCwds: [],
      lockPath: lockPath(),
    });
    expect(readFileSync(lockPath(), "utf8")).toBe("999999");
  });

  it("only increases ingest_seq; a resumed session gets higher seqs", () => {
    const a = transcript("a.jsonl");
    const b = transcript("b.jsonl");
    writeFileSync(a, meta({ nativeId: "a" }) + "a1\na2\n");
    writeFileSync(b, meta({ nativeId: "b" }) + "b1\n");
    run();
    appendFileSync(a, "a3\n");
    run();
    const rows = db
      .prepare("SELECT text, ingest_seq AS seq FROM message ORDER BY ingest_seq")
      .all() as Array<{ text: string; seq: number }>;
    expect(rows.map((r) => r.text)).toEqual(["a1", "a2", "b1", "a3"]);
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
  });

  it("keeps captured data when the source file disappears", () => {
    const file = transcript("a.jsonl");
    writeFileSync(file, meta({ nativeId: "a" }) + "one\n");
    run();
    unlinkSync(file);
    run();
    expect(count("SELECT COUNT(*) n FROM message")).toBe(1);
    expect(count("SELECT COUNT(*) n FROM session")).toBe(1);
  });

  it("skips sessions under an ignored cwd, including later appends", () => {
    const secret = join(dir, "secret");
    mkdirSync(secret);
    const file = transcript("a.jsonl");
    writeFileSync(file, meta({ nativeId: "a", cwd: join(secret, "sub") }) + "one\n");
    expect(run({ ignoreCwds: [secret] }).newMessages).toBe(0);
    appendFileSync(file, "two\n");
    expect(run({ ignoreCwds: [secret] }).newMessages).toBe(0);
    expect(count("SELECT COUNT(*) n FROM message")).toBe(0);
    expect(count("SELECT COUNT(*) n FROM session")).toBe(0);
  });

  it("ignores subagent directories under Claude projects", () => {
    const file = transcript("a.jsonl");
    writeFileSync(file, meta({ nativeId: "a" }) + "one\n");
    mkdirSync(join(claudeRoot, "proj", "a", "subagents"), { recursive: true });
    writeFileSync(join(claudeRoot, "proj", "a", "subagents", "x.jsonl"), "sub\n");
    expect(run().files).toBe(1);
  });

  it("merges session meta: title latest wins, started_at earliest, nulls do not erase", () => {
    const file = transcript("a.jsonl");
    writeFileSync(
      file,
      meta({ nativeId: "a", title: "first", cwd: "/nowhere", startedAt: "2026-01-01T00:00:00Z" }) +
        "one\n",
    );
    run();
    appendFileSync(file, meta({ title: "second", startedAt: "2026-06-01T00:00:00Z" }) + "two\n");
    run();
    expect(db.prepare("SELECT title, cwd, started_at FROM session").get()).toEqual({
      title: "second",
      cwd: "/nowhere",
      started_at: "2026-01-01T00:00:00Z",
    });
  });
});

describe("search and read", () => {
  let repoA: string;
  let repoB: string;

  const gitRepo = (name: string) => {
    const path = join(dir, name);
    mkdirSync(path);
    execFileSync("git", ["init", "-q"], { cwd: path });
    return execFileSync("git", ["-C", path, "rev-parse", "--show-toplevel"]).toString().trim();
  };

  beforeEach(() => {
    repoA = gitRepo("repoA");
    repoB = gitRepo("repoB");
    writeFileSync(
      transcript("a.jsonl"),
      meta({ nativeId: "a", cwd: repoA, title: "Session A" }) +
        "we fixed the websocket reconnect bug\nunrelated chatter\nwebsocket websocket websocket reconnect\nlast\n",
    );
    writeFileSync(
      transcript("b.jsonl"),
      meta({ nativeId: "b", cwd: repoB, title: "Session B" }) + "websocket reconnect in repo B\n",
    );
    run();
  });

  it("returns the best hit per session, ANDing terms", () => {
    const hits = searchSessions(db, { query: "websocket reconnect", repo: repoA });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ sessionId: "claude:a", title: "Session A", repo: repoA });
    expect(hits[0]?.snippet).toContain("[websocket]");
    // The snippet is the hit message's own text, not another row's.
    const [b] = searchSessions(db, { query: "websocket reconnect", repo: repoB });
    expect(b?.snippet).toBe("[websocket] [reconnect] in repo B");
  });

  it("falls back to partial matches, and picks the message with the most terms", () => {
    // A stray unmatched word still finds the session, at the all-terms message.
    const hits = searchSessions(db, { query: "websocket bug nonexistentterm", repo: repoA });
    expect(hits).toHaveLength(1);
    const page = readSession(db, {
      id: "claude:a",
      repo: repoA,
      around: hits[0]?.messageId,
      limit: 1,
    });
    expect(page?.messages[0]?.text).toBe("we fixed the websocket reconnect bug");
    expect(searchSessions(db, { query: "nonexistentterm", repo: repoA })).toEqual([]);
  });

  it("reads the best-matching messages of a session by query", () => {
    const page = readSession(db, { id: "claude:a", repo: repoA, query: "websocket bug" });
    expect(page?.messages[0]?.text).toBe("we fixed the websocket reconnect bug");
    expect(page?.messages[0]?.index).toBe(0);
    expect(page?.messages.map((m) => m.index)).toEqual([0, 1, 2, 3]);
    expect(
      readSession(db, { id: "claude:a", repo: repoA, query: "nonexistentterm" })?.messages,
    ).toEqual([]);
    expect(readSession(db, { id: "claude:b", repo: repoA, query: "websocket" })).toBeNull();
  });

  const addSession = (name: string, lines: string[]) => {
    writeFileSync(
      transcript(`${name}.jsonl`),
      meta({ nativeId: name, cwd: repoA, title: name }) + lines.join("\n") + "\n",
    );
    run();
    return `claude:${name}`;
  };

  it("coverage follows the FTS tokenizer (diacritics fold)", () => {
    // Both terms match message 0 via folding; message 1 has one term but a stronger bm25.
    const id = addSession("fold", ["Résumé du Café", "cafe cafe cafe cafe cafe", "filler"]);
    const page = readSession(db, { id, repo: repoA, query: "cafe resume", limit: 1 });
    expect(page?.messages[0]?.text).toBe("Résumé du Café");
    const hit = searchSessions(db, { query: "cafe resume", repo: repoA }).find(
      (h) => h.sessionId === id,
    );
    const around = readSession(db, { id, repo: repoA, around: hit?.messageId, limit: 1 });
    expect(around?.messages[0]?.text).toBe("Résumé du Café");
  });

  it("dedupes terms case-insensitively", () => {
    // Without dedupe the repeated term counts twice and beats the two-distinct-term message.
    const id = addSession("dupes", [
      "f0",
      "f1",
      "f2",
      "websocket",
      "f4",
      "f5",
      "f6",
      "reconnect error " + "filler ".repeat(30),
      "f8",
      "f9",
    ]);
    const page = readSession(db, { id, repo: repoA, query: "WebSocket websocket reconnect error" });
    expect(page?.messages[1]?.text.startsWith("reconnect error")).toBe(true);
  });

  it("caps query-read text and total messages", () => {
    const long = "needle " + "x".repeat(5000);
    const id = addSession(
      "big",
      Array.from({ length: 60 }, (_, i) => (i % 2 ? long : "needle short")),
    );
    const page = readSession(db, { id, repo: repoA, query: "needle" });
    expect(page?.messages.length).toBeLessThanOrEqual(15);
    expect(page?.messages.every((m) => m.text.length <= 2001)).toBe(true);
    expect(page?.messages.some((m) => m.text.endsWith("…"))).toBe(true);
  });

  it("emits query-read groups best-first, chronological within a group, without duplicates", () => {
    const lines = Array.from({ length: 12 }, (_, i) => `filler ${i}`);
    lines[2] = "alpha only";
    lines[9] = "alpha beta together";
    lines[3] = "alpha again";
    const id = addSession("groups", lines);
    const page = readSession(db, { id, repo: repoA, query: "alpha beta" });
    const indexes = page?.messages.map((m) => m.index) ?? [];
    // Best match (9) first with neighbours, then the 2/3 matches merged without repeats.
    expect(indexes.slice(0, 3)).toEqual([8, 9, 10]);
    expect(new Set(indexes).size).toBe(indexes.length);
    expect(indexes.slice(3)).toEqual(indexes.slice(3).toSorted((a, b) => a - b));
  });

  it("scopes search to the repo unless allRepos", () => {
    const all = searchSessions(db, { query: "websocket", repo: repoA, allRepos: true });
    expect(all.map((h) => h.sessionId).sort()).toEqual(["claude:a", "claude:b"]);
    expect(searchSessions(db, { query: "websocket", repo: repoB }).map((h) => h.sessionId)).toEqual(
      ["claude:b"],
    );
  });

  it("does not throw on FTS special characters", () => {
    for (const query of ['"', "a AND", "foo*", "(", "col:val", "NEAR(a b)", "-x", "'; --", "   "]) {
      expect(() => searchSessions(db, { query, repo: repoA })).not.toThrow();
    }
  });

  it("pages reads, centers on `around`, and reads from the end", () => {
    const first = readSession(db, { id: "claude:a", repo: repoA, limit: 2 });
    expect(first?.total).toBe(4);
    expect(first?.messages.map((m) => m.text)).toEqual([
      "we fixed the websocket reconnect bug",
      "unrelated chatter",
    ]);
    const tail = readSession(db, { id: "claude:a", repo: repoA, start: -2, limit: 5 });
    expect(tail?.messages.map((m) => m.text)).toEqual([
      "websocket websocket websocket reconnect",
      "last",
    ]);
    const hit = searchSessions(db, { query: "websocket", repo: repoA })[0];
    const around = readSession(db, {
      id: "claude:a",
      repo: repoA,
      around: hit?.messageId,
      limit: 2,
    });
    expect(around?.messages.map((m) => m.id)).toContain(hit?.messageId);
  });

  it("returns nothing for a null repo unless allRepos", () => {
    writeFileSync(
      transcript("c.jsonl"),
      meta({ nativeId: "c", title: "No repo" }) + "websocket orphan\n",
    );
    run();
    expect(searchSessions(db, { query: "orphan", repo: null })).toEqual([]);
    expect(searchSessions(db, { query: "orphan", repo: null, allRepos: true })).toHaveLength(1);
    expect(readSession(db, { id: "claude:c", repo: null })).toBeNull();
    expect(readSession(db, { id: "claude:c", repo: null, allRepos: true })?.total).toBe(1);
  });

  it("enforces repo scope on read", () => {
    expect(readSession(db, { id: "claude:b", repo: repoA })).toBeNull();
    expect(readSession(db, { id: "claude:b", repo: repoA, allRepos: true })?.total).toBe(1);
    expect(readSession(db, { id: "claude:missing", repo: repoA, allRepos: true })).toBeNull();
  });
});
