import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { searchLayers } from "../memory/layers";
import { LocalKnowledgeBackend } from "./knowledge";
import { anchorFiles, anchorsChanged, demoteChanged, parseAnchors } from "./code-anchors";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const git = (repo: string, ...args: string[]) =>
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    stdio: "ignore",
  });

/** A git repo with src/db.ts committed, plus a separate directory for the store. */
function setup() {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "clanker-anchor-repo-")));
  const data = mkdtempSync(join(tmpdir(), "clanker-anchor-data-"));
  directories.push(repo, data);
  execFileSync("git", ["init", "-q", repo]);
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src", "db.ts"), "export const pool = 10;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return { repo, data, file: join(repo, "src", "db.ts"), dbPath: join(data, "knowledge.sqlite") };
}

describe("anchorFiles / anchorsChanged", () => {
  test("anchors files inside the base checkout only, and skips missing ones", () => {
    const { repo, data } = setup();
    writeFileSync(join(data, "outside.ts"), "x");
    const anchors = anchorFiles(
      ["src/db.ts", "src/missing.ts", "src/db.ts", "../outside.ts", join(data, "outside.ts"), "src"],
      repo,
    );
    expect(anchors).toEqual([{ repo, root: repo, path: "src/db.ts", sha256: expect.any(String) }]);
    expect(anchorFiles(["outside.ts"], data)).toEqual([]);
  });

  test("detects an edit, a removal and a same-size rewrite that restores the mtime; clears when restored", () => {
    const { repo, file } = setup();
    const anchors = anchorFiles([file], repo);
    expect(anchorsChanged(anchors)).toBe(false);
    const { atime, mtime } = statSync(file);
    writeFileSync(file, "export const pool = 20;\n");
    utimesSync(file, atime, mtime);
    expect(anchorsChanged(anchors)).toBe(true);
    writeFileSync(file, "export const pool = 10;\n");
    expect(anchorsChanged(anchors)).toBe(false);
    unlinkSync(file);
    expect(anchorsChanged(anchors)).toBe(true);
  });

  test("a symlinked file keeps its path, so retargeting it is a change", () => {
    const { repo } = setup();
    writeFileSync(join(repo, "a.ts"), "a");
    writeFileSync(join(repo, "b.ts"), "b");
    symlinkSync("a.ts", join(repo, "link.ts"));
    const anchors = anchorFiles(["link.ts"], repo);
    expect(anchors[0]!.path).toBe("link.ts");
    unlinkSync(join(repo, "link.ts"));
    symlinkSync("b.ts", join(repo, "link.ts"));
    expect(anchorsChanged(anchors)).toBe(true);
  });

  test("a symlink pointing outside the checkout is not anchored, and retargeting one outside is a change", () => {
    const { repo, data } = setup();
    writeFileSync(join(data, "secret.ts"), "s");
    symlinkSync(join(data, "secret.ts"), join(repo, "out.ts"));
    expect(anchorFiles(["out.ts"], repo)).toEqual([]);
    writeFileSync(join(repo, "a.ts"), "a");
    symlinkSync("a.ts", join(repo, "link.ts"));
    const anchors = anchorFiles(["link.ts"], repo);
    unlinkSync(join(repo, "link.ts"));
    writeFileSync(join(data, "a.ts"), "a");
    symlinkSync(join(data, "a.ts"), join(repo, "link.ts"));
    expect(anchorsChanged(anchors)).toBe(true);
  });

  test("anchors of the caller's repository are checked in the caller's worktree", () => {
    const { repo, data, file } = setup();
    const other = join(data, "wt");
    git(repo, "worktree", "add", "-q", other);
    const anchors = anchorFiles([file], repo);
    expect(anchorsChanged(anchors, other)).toBe(false);
    writeFileSync(join(other, "src", "db.ts"), "export const pool = 99;\n");
    expect(anchorsChanged(anchors, other)).toBe(true);
    expect(anchorsChanged(anchors, repo)).toBe(false);
    // Saved in the worktree, checked from the main checkout after the worktree is gone.
    const fromWorktree = anchorFiles([join(other, "src", "db.ts")], other);
    git(repo, "worktree", "remove", "--force", other);
    expect(anchorsChanged(fromWorktree, repo)).toBe(true);
  });

  test("an anchor whose checkout is gone is ignored rather than reported as changed", () => {
    expect(anchorsChanged([{ repo: null, root: "/nonexistent-root-xyz", path: "a.ts", sha256: "x" }])).toBe(false);
  });

  test("a changed hit loses three places; fresh hits win ties", () => {
    const hit = (id: string, codeChanged = false) => ({ id, codeChanged });
    const ranked = demoteChanged([hit("c", true), hit("f1"), hit("f2"), hit("f3"), hit("f4"), hit("f5")]);
    expect(ranked.map((h) => h.id)).toEqual(["f1", "f2", "f3", "c", "f4", "f5"]);
  });

  test("malformed stored values parse to no anchors; pre-repo anchors get repo null", () => {
    expect(parseAnchors("not json")).toEqual([]);
    expect(parseAnchors('{"root":"/"}')).toEqual([]);
    expect(parseAnchors('[{"root":"/","path":1,"sha256":"x"}]')).toEqual([]);
    expect(parseAnchors('[{"root":"/r","path":"a","sha256":"x"}]')).toEqual([
      { repo: null, root: "/r", path: "a", sha256: "x" },
    ]);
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
    const { repo, file, dbPath } = setup();
    const store = new LocalKnowledgeBackend({ dbPath });
    // The anchored note matches "pool" more strongly, so it ranks first while fresh.
    const anchored = await store.remember(fix("Pool exhaustion: pool size fix", anchorFiles([file], repo)));
    const plain = await store.remember(fix("Exhaustion note"));
    const hits = async () => (await store.search({ query: "pool", limit: 5 })).map((i) => i.id);
    expect(await hits()).toEqual([anchored.id, plain.id]);
    expect(store.listForIndex({ limit: 10 }).map((i) => i.id)).toContain(anchored.id);

    writeFileSync(file, "export const pool = 50;\n");
    expect(await hits()).toEqual([plain.id, anchored.id]);
    expect((await store.search({ query: "pool", limit: 1 })).map((i) => i.id)).toEqual([plain.id]);
    expect(store.listForIndex({ limit: 10 }).map((i) => i.id)).toEqual([plain.id]);
    // include_stale ranks by relevance alone.
    expect((await store.search({ query: "pool", limit: 5, includeStale: true }))[0]!.id).toBe(anchored.id);

    writeFileSync(file, "export const pool = 10;\n");
    expect(await hits()).toEqual([anchored.id, plain.id]);
    store.close();
  });

  test("a verified fix whose code changed is recommended as a candidate, not for reuse", async () => {
    const { repo, file, dbPath } = setup();
    const store = new LocalKnowledgeBackend({ dbPath, installationId: "agent-a" });
    const note = await store.remember(fix("Pool fix", anchorFiles([file], repo)));
    await store.recordUse({
      knowledgeId: note.id,
      episodeId: "episode-b",
      outcome: "decisive",
      appliedSummary: "The focused test passed.",
      verificationEvidence: "test:pool",
      installationId: "agent-b",
    });
    const item = async () => (await store.get(note.id, false)).item;
    expect(await item()).toMatchObject({ status: "verified", reuseRecommendation: "reuse" });
    writeFileSync(file, "export const pool = 50;\n");
    expect(await item()).toMatchObject({ status: "verified", codeChanged: true, reuseRecommendation: "candidate" });
    store.close();
  });

  test("a revise without anchors keeps them, [] clears them, new ones re-anchor; delete drops them", async () => {
    const { repo, file, dbPath } = setup();
    const store = new LocalKnowledgeBackend({ dbPath });
    const note = await store.remember(fix("Pool exhaustion fix", anchorFiles([file], repo)));
    writeFileSync(file, "export const pool = 50;\n");
    const changed = async () => (await store.get(note.id, false)).item.codeChanged;

    await store.revise({ id: note.id, ...fix("Pool exhaustion fix, reworded") });
    expect(await changed()).toBe(true);
    await store.revise({ id: note.id, ...fix("Pool exhaustion fix, reworded", anchorFiles([file], repo)) });
    expect(await changed()).toBe(false);
    writeFileSync(file, "export const pool = 60;\n");
    await store.revise({ id: note.id, ...fix("Pool exhaustion fix, reworded", []) });
    expect(await changed()).toBe(false);

    const other = await store.remember(fix("Other fix", anchorFiles([file], repo)));
    await store.delete(other.id);
    expect(store.codeChangedIds([other.id]).size).toBe(0);
    store.close();
  });

  test("a replayed operation with the file edited in between returns the first result", async () => {
    const { repo, file, dbPath } = setup();
    const store = new LocalKnowledgeBackend({ dbPath });
    const first = await store.remember({ ...fix("Pool fix", anchorFiles([file], repo)), operationId: "op-12345678" });
    writeFileSync(file, "export const pool = 50;\n");
    const replay = await store.remember({ ...fix("Pool fix", anchorFiles([file], repo)), operationId: "op-12345678" });
    expect(replay.id).toBe(first.id);
    store.close();
  });

  test("layered search applies the penalty once across stores", async () => {
    const { repo, data, file, dbPath } = setup();
    const team = new LocalKnowledgeBackend({ dbPath });
    const personal = new LocalKnowledgeBackend({ dbPath: join(data, "personal.sqlite") });
    await team.remember(fix("Pool exhaustion: pool size fix", anchorFiles([file], repo)));
    const fresh = await personal.remember({
      ...fix("Pool note"),
      scope: "repository",
      repositoryId: "/work/app",
    });
    writeFileSync(file, "export const pool = 50;\n");
    const [top] = await searchLayers(team, personal, { query: "pool", limit: 1 }, "/work/app");
    expect(top!.id).toBe(fresh.id);
    team.close();
    personal.close();
  });
});
