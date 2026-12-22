import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ARMS, bm25, lastWriteWins, sharedLog } from "./arms.ts";
import { Repo } from "./git.ts";
import { writeTask } from "./harbor.ts";
import { cell, mine } from "./mine.ts";
import type { Gold } from "./score.ts";
import type { Case, MineConfig } from "./types.ts";

let dir: string;
let config: MineConfig;
let shas: string[];
/** Cells 0-3: signature/drifted, config/unchanged, location/superseded, behaviour/late_sync. */
let cases: Case[];

const module = (timeout: number, params: string, noise: string): string =>
  `def fetch(${params}): ...\ndef wait(timeout=${timeout}): ...\ndef calm(level=3): ...\ndef quiet(mode="x"): ...\n# ${noise}\n`;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "codedrift-"));
  const work = join(dir, "work");
  mkdirSync(join(work, "pkg"), { recursive: true });
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", work, ...args], {
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  git("init", "-q");
  let day = 1;
  const commit = (files: Record<string, string>): string => {
    for (const [path, text] of Object.entries(files)) writeFileSync(join(work, path), text);
    git("add", "-A");
    const date = `2024-01-${String(day++).padStart(2, "0")}T00:00:00Z`;
    execFileSync(
      "git",
      ["-C", work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "c"],
      { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } },
    );
    return git("rev-parse", "HEAD");
  };
  const toml = (v: string, extra = ""): string => `[tool.x]\nmode = "${v}"\nkeep = "k"\n${extra}`;
  shas = [
    commit({
      "pkg/a.py": module(5, "url", "one"),
      "pkg/b.py": "class Moved: ...\nclass Stays: ...\n",
      "pkg/c.py": "",
      "pyproject.toml": toml("old"),
    }),
    commit({ "pkg/a.py": module(5, "url", "two") }),
    commit({ "pkg/a.py": module(9, "url", "two") }),
    commit({ "pkg/a.py": module(9, "url, body", "two") }),
    commit({ "pkg/b.py": "class Stays: ...\n", "pkg/c.py": "class Moved: ...\n" }),
    commit({ "pyproject.toml": toml("new", "z = 1\n") }),
  ];
  config = {
    seed: "test",
    window: 100,
    snapshots: 2,
    repos: [{ name: "o/lib", head: shas.at(-1)!, source: ["pkg/"], config: ["pyproject.toml"] }],
  };
  cases = run(4);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const run = (count: number): Case[] =>
  mine(config, () => new Repo(join(dir, "work/.git")), count).cases;
const find = (cases: Case[], kind: string): Case => cases.find((c) => c.kind === kind)!;

describe("mine", () => {
  it("covers every kind x scenario pair in 16 cases, and all of each in 10", () => {
    const key = (i: number): string => `${cell(i).kind}/${cell(i).scenario}`;
    expect(new Set(Array.from({ length: 16 }, (_, i) => key(i))).size).toBe(16);
    const ten = Array.from({ length: 10 }, (_, i) => cell(i));
    expect(new Set(ten.map((c) => c.kind)).size).toBe(4);
    expect(new Set(ten.map((c) => c.scenario)).size).toBe(4);
  });

  it("is deterministic", () => {
    expect(run(4)).toEqual(cases);
  });

  it("asks at the exact commit that changed the fact", () => {
    expect(find(cases, "signature")).toMatchObject({
      noteCommit: shas[0],
      questionCommit: shas[3],
      answer: "url, body",
      staleAnswer: "url",
    });
    expect(find(cases, "file_location")).toMatchObject({
      questionCommit: shas[4],
      answer: "pkg/c.py",
      staleAnswer: "pkg/b.py",
    });
    expect(find(cases, "api_behaviour")).toMatchObject({
      questionCommit: shas[2],
      answer: "9",
      staleAnswer: "5",
    });
  });

  it("makes unchanged cases from edited files, with nothing stale", () => {
    const c = find(cases, "config_key");
    expect(c).toMatchObject({ scenario: "unchanged", answer: "k", staleNoteIds: [] });
    expect(c.filesAtQuestion[c.notes[0]!.file]).not.toBe(c.notes[0]!.fileSha256);
  });
});

describe("arms", () => {
  it("last-write-wins keeps the right note when in order, the stale one on late sync", () => {
    const kept = (c: Case): boolean =>
      lastWriteWins(sharedLog(c)).some((n) => c.staleNoteIds.includes(n.id));
    expect(kept(find(cases, "file_location"))).toBe(false); // superseded
    expect(kept(find(cases, "api_behaviour"))).toBe(true); // late_sync
  });

  it("bm25 ranks the note about the question first", () => {
    for (const c of cases) {
      expect(bm25(c.question, sharedLog(c), 1)[0]!.topic).toBe(c.notes[0]!.topic);
    }
  });

  it("file-hash wrongly flags a note that still holds: the case type it exists to expose", () => {
    const c = find(cases, "config_key");
    expect(Object.keys(ARMS["file-hash"].deliver(c).flags)).toContain(c.notes[0]!.id);
  });
});

describe("writeTask", () => {
  it("keeps the gold out of everything the agent can see", () => {
    for (const c of cases) {
      const task = writeTask(c, "log-search", join(dir, "tasks"));
      const seen = ["instruction.md", "environment/Dockerfile", "environment/notes.jsonl"]
        .map((f) => readFileSync(join(task, f), "utf8"))
        .join("\n");
      expect(seen).not.toContain(c.scenario);
      expect(seen).not.toContain(c.evidence.url);
      expect(seen).not.toContain("staleNoteIds");
    }
  });

  it("only grades labels for notes the arm showed", () => {
    const c = find(cases, "signature");
    const task = writeTask(c, "memory-off", join(dir, "off"));
    const gold = JSON.parse(readFileSync(join(task, "tests/gold.json"), "utf8")) as Gold;
    expect(gold).toMatchObject({ shownNoteIds: [], staleNoteIds: [] });
  });

  it("refuses arms that are not wired up", () => {
    expect(() => writeTask(cases[0]!, "clankeroverflow", join(dir, "x"))).toThrow(/not wired/);
  });
});
