import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { LocalKnowledgeBackend } from "./knowledge";
import { anchorFiles, anchorsChanged, demoteChanged, parseAnchors } from "./code-anchors";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A git repo with src/db.ts, plus a separate directory for the store. */
function setup() {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "clanker-anchor-repo-")));
  const data = mkdtempSync(join(tmpdir(), "clanker-anchor-data-"));
  directories.push(repo, data);
  execFileSync("git", ["init", "-q", repo]);
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src", "db.ts"), "export const pool = 10;\n");
  return { repo, dbPath: join(data, "knowledge.sqlite") };
}

describe("anchorFiles / anchorsChanged", () => {
  test("anchors a relative path to the git toplevel and skips files that do not exist", () => {
    const { repo } = setup();
    const anchors = anchorFiles(["src/db.ts", "src/missing.ts", "src/db.ts"], repo);
    expect(anchors).toEqual([{ root: repo, path: "src/db.ts", sha256: expect.any(String) }]);
    expect(anchorFiles([join(repo, "src")], repo)).toEqual([]);
  });

  test("detects an edit and a removal, and clears again when the content is restored", () => {
    const { repo } = setup();
    const file = join(repo, "src", "db.ts");
    const anchors = anchorFiles([file], "/");
    expect(anchorsChanged(anchors)).toBe(false);
    writeFileSync(file, "export const pool = 20;\n");
    expect(anchorsChanged(anchors)).toBe(true);
    writeFileSync(file, "export const pool = 10;\n");
    expect(anchorsChanged(anchors)).toBe(false);
    unlinkSync(file);
    expect(anchorsChanged(anchors)).toBe(true);
  });

  test("an anchor whose root is gone is ignored rather than reported as changed", () => {
    expect(anchorsChanged([{ root: "/nonexistent-root-xyz", path: "a.ts", sha256: "x" }])).toBe(false);
  });

  test("a changed hit loses three places; fresh hits win ties", () => {
    const hit = (id: string, codeChanged = false) => ({ id, codeChanged });
    const ranked = demoteChanged([hit("c", true), hit("f1"), hit("f2"), hit("f3"), hit("f4"), hit("f5")]);
    expect(ranked.map((h) => h.id)).toEqual(["f1", "f2", "f3", "c", "f4", "f5"]);
  });

  test("malformed stored values parse to no anchors", () => {
    expect(parseAnchors("not json")).toEqual([]);
    expect(parseAnchors('{"root":"/"}')).toEqual([]);
    expect(parseAnchors('[{"root":"/","path":1,"sha256":"x"}]')).toEqual([]);
  });
});

describe("code-anchored notes in the local store", () => {
  const fix = (title: string, codeAnchors?: ReturnType<typeof anchorFiles>) => ({
    kind: "fix" as const,
    title,
    content: `${title}: raise the pool size in src/db.ts`,
    sourceDigest: "sha256:x",
    codeAnchors,
  });

  test("a fix ranks lower and leaves the session index once its file changes, until restored", async () => {
    const { repo, dbPath } = setup();
    const file = join(repo, "src", "db.ts");
    const store = new LocalKnowledgeBackend({ dbPath });
    // The anchored note matches "pool" more strongly, so it ranks first while fresh.
    const anchored = await store.remember(fix("Pool exhaustion: pool size fix", anchorFiles([file], "/")));
    const plain = await store.remember(fix("Exhaustion note"));
    const hits = async () => (await store.search({ query: "pool", limit: 5 })).map((i) => i.id);
    expect(await hits()).toEqual([anchored.id, plain.id]);
    expect(store.listForIndex({ limit: 10 }).map((i) => i.id)).toContain(anchored.id);

    writeFileSync(file, "export const pool = 50;\n");
    expect(await hits()).toEqual([plain.id, anchored.id]);
    expect(store.listForIndex({ limit: 10 }).map((i) => i.id)).toEqual([plain.id]);
    const [, demoted] = await store.search({ query: "pool", limit: 5 });
    expect(demoted).toMatchObject({ stale: true, codeChanged: true, reuseRecommendation: "candidate" });
    // include_stale ranks by relevance alone.
    expect((await store.search({ query: "pool", limit: 5, includeStale: true }))[0]!.id).toBe(anchored.id);

    writeFileSync(file, "export const pool = 10;\n");
    expect(await hits()).toEqual([anchored.id, plain.id]);
    store.close();
  });

  test("a revise without anchors keeps them; with anchors it re-anchors to the current code", async () => {
    const { repo, dbPath } = setup();
    const file = join(repo, "src", "db.ts");
    const store = new LocalKnowledgeBackend({ dbPath });
    const note = await store.remember(fix("Pool exhaustion fix", anchorFiles([file], "/")));
    writeFileSync(file, "export const pool = 50;\n");

    await store.revise({ id: note.id, ...fix("Pool exhaustion fix, reworded") });
    expect((await store.get(note.id, false)).item.codeChanged).toBe(true);

    await store.revise({ id: note.id, ...fix("Pool exhaustion fix, reworded", anchorFiles([file], "/")) });
    expect((await store.get(note.id, false)).item.codeChanged).toBe(false);
    store.close();
  });

  test("a replayed operation with the file edited in between returns the first result", async () => {
    const { repo, dbPath } = setup();
    const file = join(repo, "src", "db.ts");
    const store = new LocalKnowledgeBackend({ dbPath });
    const first = await store.remember({ ...fix("Pool fix", anchorFiles([file], "/")), operationId: "op-12345678" });
    writeFileSync(file, "export const pool = 50;\n");
    const replay = await store.remember({ ...fix("Pool fix", anchorFiles([file], "/")), operationId: "op-12345678" });
    expect(replay.id).toBe(first.id);
    store.close();
  });
});
