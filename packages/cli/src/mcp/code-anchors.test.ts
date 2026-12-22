import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, test } from "vitest";

import { searchLayers } from "../memory/layers";
import { promoteNotes } from "../memory/promote";
import { LocalKnowledgeBackend } from "./knowledge";
import {
  anchorFiles,
  anchorsChanged,
  demoteChanged,
  parseAnchors,
  remoteIdentity,
} from "./code-anchors";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const git = (repo: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    {
      stdio: "ignore",
    },
  );

/**
 * A git repo with src/db.ts committed and an origin remote (so it has a
 * machine-independent identity), plus a separate directory for the store.
 */
function setup() {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "clanker-anchor-repo-")));
  const data = realpathSync(mkdtempSync(join(tmpdir(), "clanker-anchor-data-")));
  directories.push(repo, data);
  execFileSync("git", ["init", "-q", repo]);
  const origin = `https://github.com/acme/${basename(repo)}.git`;
  git(repo, "remote", "add", "origin", origin);
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src", "db.ts"), "export const pool = 10;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return {
    repo,
    data,
    origin,
    identity: `github.com/acme/${basename(repo)}`.toLowerCase(),
    file: join(repo, "src", "db.ts"),
    dbPath: join(data, "knowledge.sqlite"),
  };
}

/** Another machine's clone of `repo`, with its own remotes and git settings. */
function cloneOf(repo: string, remotes: Record<string, string>, ...config: string[]) {
  const clone = join(realpathSync(mkdtempSync(join(tmpdir(), "clanker-anchor-clone-"))), "app");
  directories.push(join(clone, ".."));
  execFileSync("git", ["clone", "-q", ...config.flatMap((c) => ["-c", c]), repo, clone]);
  git(clone, "remote", "remove", "origin");
  for (const [name, url] of Object.entries(remotes)) git(clone, "remote", "add", name, url);
  return clone;
}

describe("anchors on another machine's clone", () => {
  test("a CRLF checkout of the same commit is not a change, in either direction", () => {
    const { repo, origin } = setup();
    const windows = cloneOf(repo, { origin }, "core.autocrlf=true");
    const file = join(windows, "src", "db.ts");
    expect(readFileSync(file, "utf8")).toContain("\r\n");
    const saved = anchorFiles(["src/db.ts"], repo);
    const savedOnWindows = anchorFiles(["src/db.ts"], windows);
    expect(savedOnWindows[0]!.sha256).not.toBe(saved[0]!.sha256);
    expect(savedOnWindows[0]!.blob).toBe(saved[0]!.blob);
    expect(anchorsChanged(saved, windows)).toBe(false);
    expect(anchorsChanged(savedOnWindows, repo)).toBe(false);
    writeFileSync(file, "export const pool = 11;\r\n");
    expect(anchorsChanged(saved, windows)).toBe(true);
  });

  test("a file that only moved is not a change; moved and edited, or deleted, is", () => {
    const { repo, origin } = setup();
    const clone = cloneOf(repo, { origin });
    const saved = anchorFiles(["src/db.ts"], repo);
    git(clone, "mv", "src/db.ts", "pool.ts");
    expect(anchorsChanged(saved, clone)).toBe(false);
    writeFileSync(join(clone, "pool.ts"), "export const pool = 11;\n");
    expect(anchorsChanged(saved, clone)).toBe(true);
    git(clone, "rm", "-qf", "pool.ts");
    expect(anchorsChanged(saved, clone)).toBe(true);
  });

  test("a fork with an upstream remote matches notes saved in upstream", () => {
    const { repo, origin, identity } = setup();
    const fork = cloneOf(repo, { upstream: origin, origin: "git@github.com:someone/fork.git" });
    expect(anchorFiles(["src/db.ts"], fork)[0]!.repo).toBe("github.com/someone/fork");
    writeFileSync(join(fork, "src", "db.ts"), "export const pool = 11;\n");
    expect(anchorsChanged(anchorFiles(["src/db.ts"], repo), fork)).toBe(true);
    const upstreamOnly = cloneOf(repo, { upstream: origin });
    expect(anchorFiles(["src/db.ts"], upstreamOnly)[0]!.repo).toBe(identity);
  });

  test("a url shorthand from git config resolves to the real repository", () => {
    const { repo, origin, identity } = setup();
    const short = origin.replace("https://github.com/", "gh:");
    const clone = cloneOf(repo, { origin: short });
    git(clone, "config", "url.https://github.com/.insteadOf", "gh:");
    expect(anchorFiles(["src/db.ts"], clone)[0]!.repo).toBe(identity);
  });

  test("GitHub's SSH-over-HTTPS host is the same repository", () => {
    expect(remoteIdentity("ssh://git@ssh.github.com:443/acme/app.git")).toBe("github.com/acme/app");
  });
});

describe("anchorFiles / anchorsChanged", () => {
  test("anchors files inside the base checkout only, and skips missing ones", () => {
    const { repo, data, identity } = setup();
    writeFileSync(join(data, "outside.ts"), "x");
    const anchors = anchorFiles(
      [
        "src/db.ts",
        "src/missing.ts",
        "src/db.ts",
        "../outside.ts",
        join(data, "outside.ts"),
        "src",
      ],
      repo,
    );
    // No machine path anywhere: repository identity plus a repo-relative path.
    expect(anchors).toEqual([
      {
        repo: identity,
        path: "src/db.ts",
        sha256: expect.any(String),
        blob: expect.stringMatching(/^[0-9a-f]{40}$/),
      },
    ]);
    expect(anchorFiles(["outside.ts"], data)).toEqual([]);
  });

  test("detects an edit, a removal and a same-size rewrite that restores the mtime; clears when restored", () => {
    const { repo, file } = setup();
    const anchors = anchorFiles([file], repo);
    expect(anchorsChanged(anchors, repo)).toBe(false);
    const { atime, mtime } = statSync(file);
    writeFileSync(file, "export const pool = 20;\n");
    utimesSync(file, atime, mtime);
    expect(anchorsChanged(anchors, repo)).toBe(true);
    writeFileSync(file, "export const pool = 10;\n");
    expect(anchorsChanged(anchors, repo)).toBe(false);
    unlinkSync(file);
    expect(anchorsChanged(anchors, repo)).toBe(true);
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
    expect(anchorsChanged(anchors, repo)).toBe(true);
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
    expect(anchorsChanged(anchors, repo)).toBe(true);
  });

  test("an anchor saved on one machine is checked in another clone of the same repository", () => {
    const { repo, data, origin, file } = setup();
    const other = join(data, "machine-b");
    execFileSync("git", ["clone", "-q", repo, other]);
    git(
      other,
      "remote",
      "set-url",
      "origin",
      origin.replace("https://github.com/", "git@github.com:"),
    );
    const anchors = anchorFiles([file], repo);
    expect(anchorsChanged(anchors, other)).toBe(false);
    writeFileSync(join(other, "src", "db.ts"), "export const pool = 99;\n");
    expect(anchorsChanged(anchors, other)).toBe(true);
    expect(anchorsChanged(anchors, repo)).toBe(false);
  });

  test("anchors are checked in the caller's worktree, and another repository's anchors are ignored", () => {
    const { repo, data, file } = setup();
    const worktree = join(data, "wt");
    git(repo, "worktree", "add", "-q", worktree);
    const anchors = anchorFiles([file], repo);
    writeFileSync(join(worktree, "src", "db.ts"), "export const pool = 99;\n");
    expect(anchorsChanged(anchors, worktree)).toBe(true);
    const { repo: unrelated } = setup();
    expect(anchorsChanged(anchors, unrelated)).toBe(false);
    expect(anchorsChanged(anchors, data)).toBe(false);
  });

  test("remote URLs reduce to the same identity on every machine", () => {
    const id = "github.com/acme/app";
    expect(remoteIdentity("https://github.com/Acme/App.git")).toBe(id);
    expect(remoteIdentity("https://user:token@github.com:443/acme/app/")).toBe(id);
    expect(remoteIdentity("git@github.com:acme/app.git")).toBe(id);
    expect(remoteIdentity("ssh://git@github.com/acme/app.git")).toBe(id);
    expect(remoteIdentity("/srv/repos/app.git")).toBeNull();
    expect(remoteIdentity("file:///srv/repos/app.git")).toBeNull();
    expect(remoteIdentity("file:/home/alice/app")).toBeNull();
    // Only each scheme's own default port is dropped.
    expect(remoteIdentity("ssh://git@git.acme.dev:22/acme/app")).toBe("git.acme.dev/acme/app");
    expect(remoteIdentity("ssh://git@git.acme.dev:443/acme/app")).toBe("git.acme.dev:443/acme/app");
  });

  test("a changed hit loses three places; fresh hits win ties", () => {
    const hit = (id: string, codeChanged = false) => ({ id, codeChanged });
    const ranked = demoteChanged([
      hit("c", true),
      hit("f1"),
      hit("f2"),
      hit("f3"),
      hit("f4"),
      hit("f5"),
    ]);
    expect(ranked.map((h) => h.id)).toEqual(["f1", "f2", "f3", "c", "f4", "f5"]);
  });

  test("anchors must name a repository identity and a repo-relative path; bad entries drop alone", () => {
    const sha = "a".repeat(64);
    const ok = { repo: "github.com/acme/app", path: "src/a.ts", sha256: sha };
    expect(parseAnchors("not json")).toEqual([]);
    expect(parseAnchors(JSON.stringify([ok]))).toEqual([ok]);
    for (const bad of [
      { ...ok, sha256: "x" },
      { ...ok, path: "/etc/passwd" },
      { ...ok, path: "src/../../x" },
      { ...ok, path: "\\\\srv\\share\\x" },
      { ...ok, path: "a\u0000b" },
      // The earlier local format stored the checkout path as `repo`; it must never be published.
      { ...ok, repo: "/home/alice/project", root: "/home/alice/project" },
      { ...ok, repo: "https://user:token@github.com/acme/app" },
    ])
      expect(parseAnchors([bad, ok])).toEqual([ok]);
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
    const store = new LocalKnowledgeBackend({ dbPath, checkoutDir: repo });
    // The anchored note matches "pool" more strongly, so it ranks first while fresh.
    const anchored = await store.remember(
      fix("Pool exhaustion: pool size fix", anchorFiles([file], repo)),
    );
    const plain = await store.remember(fix("Exhaustion note"));
    const hits = async () => (await store.search({ query: "pool", limit: 5 })).map((i) => i.id);
    expect(await hits()).toEqual([anchored.id, plain.id]);
    expect(store.listForIndex({ limit: 10 }).map((i) => i.id)).toContain(anchored.id);

    writeFileSync(file, "export const pool = 50;\n");
    expect(await hits()).toEqual([plain.id, anchored.id]);
    expect((await store.search({ query: "pool", limit: 1 })).map((i) => i.id)).toEqual([plain.id]);
    expect(store.listForIndex({ limit: 10 }).map((i) => i.id)).toEqual([plain.id]);
    // include_stale ranks by relevance alone.
    expect((await store.search({ query: "pool", limit: 5, includeStale: true }))[0]!.id).toBe(
      anchored.id,
    );

    writeFileSync(file, "export const pool = 10;\n");
    expect(await hits()).toEqual([anchored.id, plain.id]);
    store.close();
  });

  test("a verified fix whose code changed is recommended as a candidate, not for reuse", async () => {
    const { repo, file, dbPath } = setup();
    const store = new LocalKnowledgeBackend({
      dbPath,
      installationId: "agent-a",
      checkoutDir: repo,
    });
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
    expect(await item()).toMatchObject({
      status: "verified",
      codeChanged: true,
      reuseRecommendation: "candidate",
    });
    store.close();
  });

  test("a revise without anchors keeps them, [] clears them, new ones re-anchor; delete drops them", async () => {
    const { repo, file, dbPath } = setup();
    const store = new LocalKnowledgeBackend({ dbPath, checkoutDir: repo });
    const note = await store.remember(fix("Pool exhaustion fix", anchorFiles([file], repo)));
    writeFileSync(file, "export const pool = 50;\n");
    const changed = async () => (await store.get(note.id, false)).item.codeChanged;

    await store.revise({ id: note.id, ...fix("Pool exhaustion fix, reworded") });
    expect(await changed()).toBe(true);
    await store.revise({
      id: note.id,
      ...fix("Pool exhaustion fix, reworded", anchorFiles([file], repo)),
    });
    expect(await changed()).toBe(false);
    writeFileSync(file, "export const pool = 60;\n");
    await store.revise({ id: note.id, ...fix("Pool exhaustion fix, reworded", []) });
    expect(await changed()).toBe(false);

    const other = await store.remember(fix("Other fix", anchorFiles([file], repo)));
    await store.delete(other.id);
    const row = new Database(dbPath, { readonly: true })
      .prepare("SELECT code_anchors FROM knowledge WHERE id = ?")
      .get(other.id) as { code_anchors: string };
    expect(row.code_anchors).toBe("[]");
    store.close();
  });

  test("a replayed operation with the file edited in between returns the first result", async () => {
    const { repo, file, dbPath } = setup();
    const store = new LocalKnowledgeBackend({ dbPath, checkoutDir: repo });
    const first = await store.remember({
      ...fix("Pool fix", anchorFiles([file], repo)),
      operationId: "op-12345678",
    });
    writeFileSync(file, "export const pool = 50;\n");
    const replay = await store.remember({
      ...fix("Pool fix", anchorFiles([file], repo)),
      operationId: "op-12345678",
    });
    expect(replay.id).toBe(first.id);
    store.close();
  });

  test("layered search applies the penalty once across stores", async () => {
    const { repo, data, file, dbPath } = setup();
    const team = new LocalKnowledgeBackend({ dbPath, checkoutDir: repo });
    const personal = new LocalKnowledgeBackend({
      dbPath: join(data, "personal.sqlite"),
      checkoutDir: repo,
    });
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
  test("promoting a personal fix carries its anchors, so the team note expires the same way", async () => {
    const { repo, data, file } = setup();
    const personal = new LocalKnowledgeBackend({
      dbPath: join(data, "personal.sqlite"),
      checkoutDir: repo,
    });
    const team = new LocalKnowledgeBackend({
      dbPath: join(data, "team.sqlite"),
      checkoutDir: repo,
    });
    const note = await personal.remember(fix("Pool exhaustion fix", anchorFiles([file], repo)));
    const [outcome] = await promoteNotes({ personal, team, ids: [note.id] });
    expect(outcome).toMatchObject({ ok: true });
    const teamId = (outcome as { teamId: string }).teamId;
    expect((await team.get(teamId, false)).item.codeAnchors).toEqual(
      (await personal.get(note.id, false)).item.codeAnchors,
    );
    writeFileSync(file, "export const pool = 50;\n");
    expect((await team.get(teamId, false)).item.codeChanged).toBe(true);
    personal.close();
    team.close();
  });
});
