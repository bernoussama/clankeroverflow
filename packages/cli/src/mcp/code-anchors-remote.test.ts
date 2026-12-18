import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test, vi } from "vitest";

/**
 * A fake hosted service shared by every backend in this file: it stores what
 * remember/revise send (anchors included) and returns it from search, the
 * way the real router stores `code_anchors` on the note.
 */
const server = {
  calls: [] as Array<{ op: string; input: Record<string, unknown> }>,
  item: null as Record<string, unknown> | null,
  offline: false,
  /** Sync feed pages, served in order. */
  pages: [] as Array<{ items: Array<Record<string, unknown>>; hasMore: boolean }>,
};
const down = () => {
  if (server.offline) throw new Error("fetch failed");
};

const hostedNote = {
  workspaceId: "w",
  scope: "workspace",
  repositoryId: null,
  kind: "fix",
  status: "provisional",
  summary: null,
  currentRevision: 1,
  sourceDigest: "sha256:x",
  sourceRef: null,
  sourceValidity: "unknown",
  sourceObservedAt: null,
  sourceValidUntil: null,
  updatedAt: "2026-12-01T00:00:00.000Z",
  deletedAt: null,
};

vi.mock("./trpc", () => ({
  createTrpcClient: () => ({
    knowledge: {
      remember: {
        mutate: async (input: Record<string, unknown>) => {
          down();
          server.calls.push({ op: "remember", input });
          server.item = {
            id: "remote-1",
            originId: input.originId,
            workspaceId: "w",
            scope: "workspace",
            repositoryId: null,
            kind: "fix",
            status: "verified",
            title: input.title,
            summary: null,
            currentRevision: 1,
            sourceDigest: "sha256:x",
            sourceRef: null,
            sourceValidity: "unknown",
            sourceObservedAt: null,
            sourceValidUntil: null,
            updatedAt: "2026-12-01T00:00:00.000Z",
            stale: false,
            reuseRecommendation: "reuse",
            codeAnchors: input.codeAnchors ?? [],
          };
          return { id: "remote-1", originId: input.originId, revision: 1, status: "provisional" };
        },
      },
      revise: {
        mutate: async (input: Record<string, unknown>) => {
          down();
          server.calls.push({ op: "revise", input });
          if (input.codeAnchors) server.item = { ...server.item, codeAnchors: input.codeAnchors };
          return {
            id: "remote-1",
            revision: 2,
            status: "provisional",
            reuseRecommendation: "candidate",
            codeAnchors: server.item?.codeAnchors ?? [],
          };
        },
      },
      search: { query: async () => (down(), server.item ? [server.item] : []) },
      sync: {
        query: async () => {
          down();
          const page = server.pages.shift() ?? { items: [], hasMore: false };
          return { ...page, nextCursor: undefined };
        },
      },
    },
  }),
}));

const { createKnowledgeBackend, LocalKnowledgeBackend } = await import("./knowledge");
const { syncKnowledgeMirror } = await import("../memory/team-index");
const { anchorFiles } = await import("./code-anchors");

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  server.calls.length = 0;
  server.item = null;
  server.offline = false;
  server.pages = [];
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const configAt = (dir: string) =>
  ({
    mode: "remote",
    serverUrl: "http://127.0.0.1:1",
    apiKey: "test",
    workspaceId: "w",
    installationId: "agent",
    repositoryId: "",
    localDbPath: join(dir, "mirror.sqlite"),
  }) as never;
const backendAt = (dir: string) => createKnowledgeBackend(configAt(dir), "remote");
/** The mirror database behind a remote backend at `dir`. */
const mirrorAt = (dir: string, checkoutDir?: string) =>
  new LocalKnowledgeBackend({ dbPath: join(dir, "mirror.sqlite"), workspaceId: "w", checkoutDir });

/** A git repo at `dir` with `origin` and db.ts = "pool 10". */
function repoAt(dir: string, origin: string) {
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "remote", "add", "origin", origin]);
  writeFileSync(join(dir, "db.ts"), "pool 10\n");
}

const fix = { kind: "fix" as const, title: "Raise the pool", content: "pool 10", sourceDigest: "sha256:x" };

test("a fix saved on machine A syncs its anchors and is flagged on machine B once B's code changes", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "clanker-remote-anchor-")));
  directories.push(root);
  const a = join(root, "a");
  const b = join(root, "b");
  execFileSync("git", ["init", "-q", a]);
  execFileSync("git", ["-C", a, "remote", "add", "origin", "git@github.com:acme/pool.git"]);
  writeFileSync(join(a, "db.ts"), "pool 10\n");
  execFileSync("git", ["init", "-q", b]);
  execFileSync("git", ["-C", b, "remote", "add", "origin", "https://github.com/acme/pool"]);
  writeFileSync(join(b, "db.ts"), "pool 10\n");

  vi.spyOn(process, "cwd").mockReturnValue(a);
  const machineA = backendAt(join(root, "data-a"));
  await machineA.remember({
    kind: "fix",
    title: "Raise the pool",
    content: "pool 10",
    sourceDigest: "sha256:x",
    codeAnchors: anchorFiles(["db.ts"], a),
  });
  // What reaches the server: repository identity, repo-relative path, fingerprint.
  expect(server.calls[0]!.input.codeAnchors).toEqual([
    { repo: "github.com/acme/pool", path: "db.ts", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
  ]);
  expect(JSON.stringify(server.calls[0]!.input.codeAnchors)).not.toContain(root);

  vi.spyOn(process, "cwd").mockReturnValue(b);
  const machineB = backendAt(join(root, "data-b"));
  const top = async () => (await machineB.search({ query: "pool", limit: 1 }))[0]!;
  expect(await top()).toMatchObject({ id: "remote-1", reuseRecommendation: "reuse" });
  writeFileSync(join(b, "db.ts"), "pool 99\n");
  expect(await top()).toMatchObject({ codeChanged: true, stale: true, reuseRecommendation: "candidate" });

  // B re-anchors the fix to its new code; the server keeps that for everyone.
  await machineB.revise({
    id: "remote-1",
    kind: "fix",
    title: "Raise the pool",
    content: "pool 99",
    sourceDigest: "sha256:y",
    codeAnchors: anchorFiles(["db.ts"], b),
  });
  expect((await top()).codeChanged).toBe(false);
  machineA.close?.();
  machineB.close?.();
});

test("a hosted revise is applied to the mirror, and an offline retry of it cannot re-anchor", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "clanker-remote-anchor-")));
  directories.push(root);
  const a = join(root, "a");
  repoAt(a, "git@github.com:acme/pool.git");
  const data = join(root, "data");
  const backend = backendAt(data);
  await backend.remember({ ...fix, codeAnchors: anchorFiles(["db.ts"], a) });
  const anchors = () => {
    const mirror = mirrorAt(data);
    try {
      return mirror.list()[0]!.codeAnchors;
    } finally {
      mirror.close();
    }
  };
  expect(anchors()).toHaveLength(1);

  const revise = (codeAnchors: ReturnType<typeof anchorFiles>) =>
    backend.revise({ id: "remote-1", operationId: "op-clear-0001", ...fix, codeAnchors });
  await revise([]);
  expect(anchors()).toEqual([]);
  server.offline = true;
  await revise(anchorFiles(["db.ts"], a));
  expect(anchors()).toEqual([]);
  backend.close?.();
});

test("an offline remember retried online with the same operation is not queued twice", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "clanker-remote-anchor-")));
  directories.push(root);
  const data = join(root, "data");
  const backend = backendAt(data);
  server.offline = true;
  const queued = await backend.remember({ ...fix, operationId: "op-remember-01" });
  expect(queued).toMatchObject({ queued: true });
  server.offline = false;
  await backend.remember({ ...fix, operationId: "op-remember-01" });
  const mirror = mirrorAt(data);
  expect(mirror.listPending()).toHaveLength(1);
  mirror.close();
  backend.close?.();
});

test("sync pulls every feed page into the mirror, with anchors other machines saved", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "clanker-remote-anchor-")));
  directories.push(root);
  const b = join(root, "b");
  repoAt(b, "https://github.com/acme/pool");
  const anchor = anchorFiles(["db.ts"], b)[0]!;
  const note = (id: string, seq: number) => ({
    ...hostedNote,
    id,
    originId: id,
    seq,
    title: `Fix ${id}`,
    codeAnchors: [anchor],
  });
  server.pages = [
    { items: [note("n1", 1)], hasMore: true },
    { items: [note("n2", 2)], hasMore: false },
  ];
  const data = join(root, "data");
  expect(await syncKnowledgeMirror(configAt(data))).toMatchObject({ pulled: 2 });
  const mirror = mirrorAt(data, b);
  expect(mirror.list().map((item) => [item.title, item.codeChanged])).toEqual(
    expect.arrayContaining([
      ["Fix n1", false],
      ["Fix n2", false],
    ]),
  );
  writeFileSync(join(b, "db.ts"), "pool 99\n");
  expect(mirror.listForIndex({ limit: 10 })).toEqual([]);
  mirror.close();
});
