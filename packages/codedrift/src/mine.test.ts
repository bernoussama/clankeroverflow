import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ARMS, bm25, lastWriteWins, sharedLog } from "./arms.ts";
import { Repo } from "./git.ts";
import { instruction, writeTask } from "./harbor.ts";
import { cell, mine } from "./mine.ts";
import { play } from "./policies.ts";
import type { PolicyId } from "./policies.ts";
import { scan } from "./scan.ts";
import { FACT_KINDS } from "./score.ts";
import type { Gold } from "./score.ts";
import { SITUATIONS } from "./types.ts";
import type { Case, MineConfig, Scan } from "./types.ts";

const HEAD = "refs/heads/main";
const MODULES = 12;
const LEAKY = 0; // this module's old values stay readable in the final checkout
const REVERTED = [10, 11];

let dir: string;
let work: string;
let history: Scan;
let cases: Case[];

/** Facts of module i, before and after its four changes. */
const state = (i: number, done: Set<string>): Record<string, string> => {
  const on = (kind: string): boolean => done.has(`${kind}${i}`);
  const hint = (text: string): string => (i === LEAKY ? `# ${text}\n` : "");
  const moved = `class Moved${i}: ...\n`;
  return {
    [`pkg/m${i}.py`]: [
      hint(`fetch${i} used to take gone${i}, and LIMIT_${i} was ${100 + i}`),
      `def fetch${i}(url, ${on("signature") ? "body" : `gone${i}`}): ...\n`,
      `LIMIT_${i} = ${on("behaviour") ? 200 + i : 100 + i}\n`,
      `def calm${i}(level): ...\nSTAYS_${i} = "s${i}"\nclass Stays${i}: ...\n`,
    ].join(""),
    [`pkg/home${i}.py`]: on("location") ? hint(`Moved${i} is in away`) : moved,
    [`pkg/away${i}.py`]: on("location") ? moved : "",
  };
};
const project = (done: Set<string>): string =>
  Array.from({ length: MODULES }, (_, i) =>
    [
      i === LEAKY ? `# key${i} was old${i}\n` : "",
      `key${i} = "${done.has(`config${i}`) ? "new" : "old"}${i}"\nkeep${i} = "k${i}"\n`,
    ].join(""),
  ).reduce((all, line) => all + line, "[tool.x]\n");

const git = (args: string[], input?: string): string =>
  execFileSync("git", ["--git-dir", work, ...args], { encoding: "utf8", input }).trim();

const run = (): Case[] => {
  const config: MineConfig = { seed: "t", window: 200, repos: [{ name: "o/lib", head: HEAD }] };
  const repo = new Repo(work);
  return mine(config, { scan: () => history, open: () => repo }, 48).cases;
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "codedrift-"));
  work = join(dir, "work");
  git(["init", "-q", "--bare"]);
  const done = new Set<string>();
  const log: string[] = [];
  const data = (text: string): string => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const commit = (): void => {
    const files = Array.from({ length: MODULES }, (_, i) => Object.entries(state(i, done)));
    const time = Date.UTC(2024, 0, 1 + 2 * log.length) / 1000;
    log.push(
      `commit refs/heads/main\ncommitter t <t@t> ${time} +0000\n${data("c")}deleteall\n`.concat(
        ...[...files.flat(), ["pyproject.toml", project(done)] as const].map(
          ([path, text]) => `M 100644 inline ${path}\n${data(text)}`,
        ),
      ),
    );
  };
  commit();
  for (const kind of ["signature", "behaviour", "location", "config"]) {
    for (let i = 0; i < MODULES; i++) {
      done.add(`${kind}${i}`);
      commit();
    }
    for (const i of REVERTED) {
      done.delete(`${kind}${i}`);
      commit();
    }
  }
  git(["fast-import", "--quiet"], log.join(""));
  history = scan(new Repo(work), HEAD, 200);
  cases = run();
}, 60_000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("mine", () => {
  it("covers every situation in any 12 cases and every kind with each in any 48", () => {
    const situation = (i: number): string => `${cell(i).mode}/${cell(i).scenario}`;
    const covered = (from: number, to: number, key: (i: number) => string): number =>
      new Set(Array.from({ length: to - from }, (_, i) => key(from + i))).size;
    expect(covered(0, 12, situation)).toBe(SITUATIONS.length);
    expect(covered(36, 48, situation)).toBe(SITUATIONS.length);
    expect(covered(0, 48, (i) => `${cell(i).kind}/${situation(i)}`)).toBe(48);
  });

  it("fills every cell when the history has enough changes, the same way each time", () => {
    expect(cases).toHaveLength(48);
    expect(run()).toEqual(cases);
  });

  it("uses each change once and points at the exact commit that made it", () => {
    const changes = cases.flatMap((c) => c.changeCommit ?? []);
    expect(new Set(changes).size).toBe(changes.length);
    for (const c of cases.filter((c) => c.changeCommit)) {
      const [, file, name] = c.notes[0]!.topic.split("|");
      const show = (commit: string): string =>
        git(["show", commit, "--format=", "--", file || "."]);
      expect(show(c.changeCommit!)).toContain(name!.split(".").at(-1));
    }
  });

  it("orders notes in time and delays only the old one on late sync", () => {
    for (const { scenario, notes } of cases) {
      const [old, corrected] = notes;
      expect(notes).toHaveLength(["drifted", "unchanged"].includes(scenario) ? 1 : 2);
      if (!corrected) continue;
      expect(old!.writtenAt < corrected.writtenAt).toBe(true);
      expect(old!.receivedAt > corrected.receivedAt).toBe(scenario === "late_sync");
    }
  });

  it("makes unchanged cases from edited files", () => {
    for (const c of cases.filter((c) => c.scenario === "unchanged")) {
      expect(c.filesAtQuestion[c.notes[0]!.file]).not.toBe(c.notes[0]!.fileSha256);
      expect(c).toMatchObject({ staleNoteIds: [], wrongVersion: null, answer: c.current });
    }
  });

  it("never asks about the past when the checkout still mentions the old value", () => {
    const leaky = cases.filter((c) => c.changeCommit && /\D0`/.test(c.question));
    expect(leaky.length).toBeGreaterThan(0);
    expect(leaky.map((c) => c.mode)).not.toContain("past");
  });

  it("adds distractors that are true and say nothing about the question", () => {
    for (const c of cases) {
      expect(c.distractors).toHaveLength(24);
      expect(c.distractors.map((n) => n.topic)).not.toContain(c.notes[0]!.topic);
    }
  });
});

describe("reference policies", () => {
  const reward = (c: Case, policy: PolicyId): number =>
    play(c, policy, ARMS["log-search"].deliver(c)).reward;

  it("a careful reader solves every case from the shared log", () => {
    expect(cases.filter((c) => reward(c, "careful") !== 1)).toEqual([]);
  });

  it("reading code alone settles the present, but not a changed past or a missing checkout", () => {
    for (const c of cases) {
      const settled = c.mode === "current" || (c.mode === "past" && c.scenario === "unchanged");
      expect(play(c, "code only", ARMS["memory-off"].deliver()).answer_correct).toBe(
        Number(settled),
      );
    }
  });

  it("no fixed rule about notes wins everywhere", () => {
    const rules = ["newest received", "newest written", "call every note stale"] as const;
    for (const rule of rules) {
      expect(cases.some((c) => reward(c, rule) === 0)).toBe(true);
      expect(cases.some((c) => reward(c, rule) === 1)).toBe(true);
    }
  });
});

describe("arms", () => {
  const find = (mode: string, scenario: string): Case =>
    cases.find((c) => c.mode === mode && c.scenario === scenario)!;

  it("last-write-wins keeps the right note when in order, the stale one on late sync", () => {
    const kept = (c: Case): boolean =>
      lastWriteWins(sharedLog(c)).some((n) => c.staleNoteIds.includes(n.id));
    expect(kept(find("current", "superseded"))).toBe(false);
    expect(kept(find("current", "late_sync"))).toBe(true);
  });

  it("bm25 prefers rare shared words over common ones", () => {
    const texts = ["the port is 80", "the host is x", "the timeout is 5"];
    const notes = texts.map((text, i) => ({ ...cases[0]!.notes[0]!, id: `n${i}`, text }));
    expect(bm25("what is the timeout?", notes, 1).map((n) => n.id)).toEqual(["n2"]);
  });

  it("file-hash wrongly flags a note that still holds, and needs a checkout", () => {
    const flags = (c: Case): string[] => Object.keys(ARMS["file-hash"].deliver(c).flags);
    const c = find("current", "unchanged");
    expect(flags(c)).toContain(c.notes[0]!.id);
    expect(flags(find("unseen", "superseded"))).toEqual([]);
  });
});

describe("writeTask", () => {
  const read = (task: string, file: string): string => readFileSync(join(task, file), "utf8");

  it("keeps the gold out of everything the agent can see", () => {
    for (const c of cases.slice(0, 12)) {
      const task = writeTask(c, "log-search", join(dir, "tasks"));
      const seen = ["instruction.md", "environment/Dockerfile", "environment/notes.jsonl"]
        .map((f) => read(task, f))
        .join("\n");
      for (const secret of [c.scenario, c.evidence.url, c.id, "staleNoteIds", "receivedAt"]) {
        expect(seen).not.toContain(secret);
      }
    }
  });

  it("gives no checkout, and says so, when the repo is unseen", () => {
    const c = find("unseen");
    const task = writeTask(c, "bm25", join(dir, "unseen"));
    expect(read(task, "environment/Dockerfile")).not.toContain("git fetch");
    expect(read(task, "instruction.md")).toContain("not available");
    expect(
      read(writeTask(find("past"), "bm25", join(dir, "past")), "environment/Dockerfile"),
    ).toContain("git fetch");
  });

  it("only grades labels for notes the arm showed", () => {
    const task = writeTask(find("past"), "memory-off", join(dir, "off"));
    const gold = JSON.parse(read(task, "tests/gold.json")) as Gold;
    expect(gold).toMatchObject({ shownNoteIds: [], staleNoteIds: [] });
  });

  it("refuses arms that are not wired up", () => {
    expect(() => writeTask(cases[0]!, "clankeroverflow", join(dir, "x"))).toThrow(/not wired/);
  });

  it("uses the same instructions for every arm, apart from the notes", () => {
    for (const kind of FACT_KINDS) {
      const c = cases.find((c) => c.kind === kind)!;
      const bare = instruction(c, ARMS["memory-off"].deliver());
      const tail = bare.slice(bare.indexOf(c.question));
      expect(instruction(c, ARMS["last-write-wins"].deliver(c)).endsWith(tail)).toBe(true);
    }
  });

  const find = (mode: string): Case => cases.find((c) => c.mode === mode)!;
});
