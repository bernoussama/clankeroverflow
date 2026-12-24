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
  /** Runs once after the server committed a write, before the client hears back. */
  beforeReply: null as null | (() => unknown),
  /** The workspace each API key belongs to. */
  workspaces: { test: "ws-1", rotated: "ws-1", other: "ws-2" } as Record<string, string>,
};
const reply = async () => {
  const hook = server.beforeReply;
  server.beforeReply = null;
  await hook?.();
};
const down = () => {
  if (server.offline) throw new Error("fetch failed");
};

/** retract/delete: like the router, only a hosted id is found. */
const withdraw = (op: string) => ({
  mutate: async (input: Record<string, unknown>) => {
    down();
    server.calls.push({ op, input });
    if (!["n1", "remote-1"].includes(String(input.knowledgeId))) {
      throw new Error("Knowledge item not found");
    }
    await reply();
    return { id: input.knowledgeId };
  },
});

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
  createTrpcClient: ({ apiKey }: { apiKey: string }) => ({
    knowledge: {
      retract: withdraw("retract"),
      delete: withdraw("delete"),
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
          await reply();
          return { id: "remote-1", originId: input.originId, revision: 1, status: "provisional" };
        },
      },
      revise: {
        mutate: async (input: Record<string, unknown>) => {
          down();
          server.calls.push({ op: "revise", input });
          if (server.item?.status === "retracted") {
            throw Object.assign(new Error("Knowledge item was retracted"), {
              data: { code: "PRECONDITION_FAILED" },
            });
          }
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
      get: {
        query: async (input: Record<string, unknown>) => {
          down();
          server.calls.push({ op: "get", input });
          return { item: { ...server.item, id: input.id }, content: null, evidence: [], links: [] };
        },
      },
      sync: {
        query: async (input: Record<string, unknown>) => {
          down();
          server.calls.push({ op: "sync", input });
          const page = server.pages.shift() ?? { items: [], hasMore: false };
          return { ...page, nextCursor: undefined, workspaceId: server.workspaces[apiKey] };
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
  server.beforeReply = null;
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const configAt = (dir: string, overrides: Record<string, unknown> = {}) =>
  ({
    mode: "remote",
    serverUrl: "http://127.0.0.1:1",
    apiKey: "test",
    workspaceId: "w",
    installationId: "agent",
    repositoryId: "",
    localDbPath: join(dir, "mirror.sqlite"),
    ...overrides,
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

const fix = {
  kind: "fix" as const,
  title: "Raise the pool",
  content: "pool 10",
  sourceDigest: "sha256:x",
};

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
    {
      repo: "github.com/acme/pool",
      path: "db.ts",
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      blob: expect.stringMatching(/^[0-9a-f]{40}$/),
    },
  ]);
  expect(JSON.stringify(server.calls[0]!.input.codeAnchors)).not.toContain(root);

  vi.spyOn(process, "cwd").mockReturnValue(b);
  const machineB = backendAt(join(root, "data-b"));
  const top = async () => (await machineB.search({ query: "pool", limit: 1 }))[0]!;
  expect(await top()).toMatchObject({ id: "remote-1", reuseRecommendation: "reuse" });
  writeFileSync(join(b, "db.ts"), "pool 99\n");
  expect(await top()).toMatchObject({
    codeChanged: true,
    stale: true,
    reuseRecommendation: "candidate",
  });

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

const tempRoot = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "clanker-remote-sync-")));
  directories.push(root);
  return root;
};
const feedNote = (id: string, seq: number, extra: Record<string, unknown> = {}) => ({
  ...hostedNote,
  id,
  originId: id,
  seq,
  title: `Fix ${id}`,
  codeAnchors: [],
  ...extra,
});

test("the feed is pulled whole, and tombstones and incompatible flags reach the mirror", async () => {
  const data = join(tempRoot(), "data");
  server.pages = [{ items: [feedNote("n1", 1), feedNote("n2", 2)], hasMore: false }];
  await syncKnowledgeMirror(configAt(data, { repositoryId: "repo-a" }));
  // The cursor covers the whole workspace, so the feed is never filtered by repository.
  expect(server.calls.find((call) => call.op === "sync")!.input).not.toHaveProperty("repositoryId");

  const mirror = mirrorAt(data);
  const n1 = mirror.localIdFor("n1");
  mirror.queuePending("record_use", { knowledgeId: n1 }, { knowledgeId: n1 });
  mirror.close();
  server.pages = [
    {
      items: [
        feedNote("n1", 3, { title: "", deletedAt: "2026-12-02T00:00:00.000Z" }),
        feedNote("n2", 4, { incompatible: true }),
      ],
      hasMore: false,
    },
  ];
  await syncKnowledgeMirror(configAt(data));
  const after = mirrorAt(data);
  // The hosted delete purged the body and the queued write, like a local delete.
  expect(after.listPending()).toEqual([]);
  await expect(after.get(n1)).rejects.toThrow();
  expect(after.listForIndex({ limit: 10 })).toEqual([]);
  after.close();
});

test("a replayed hosted revision does not overwrite newer synced content", async () => {
  const data = join(tempRoot(), "data");
  const backend = backendAt(data);
  await backend.remember(fix);
  // Another machine revised the note twice; this mirror synced revision 3.
  server.pages = [
    {
      items: [
        feedNote("remote-1", 5, { originId: undefined, title: "Pool v3", currentRevision: 3 }),
      ],
      hasMore: false,
    },
  ];
  await backend.sync!({});
  // A retry of an older hosted revise returns revision 2.
  const old = { id: "remote-1", operationId: "op-old-rev-02", ...fix, title: "Pool v2" };
  await backend.revise(old);
  // Retried again while offline, the same operation replays the hosted result.
  server.offline = true;
  await backend.revise(old);
  const mirror = mirrorAt(data);
  expect(mirror.list()[0]).toMatchObject({ title: "Pool v3", currentRevision: 3 });
  mirror.close();
  backend.close?.();
});

test("a mirror of one workspace is not used, queued into or synced with another workspace's key", async () => {
  const data = join(tempRoot(), "data");
  await syncKnowledgeMirror(configAt(data));
  server.offline = true;
  const a = backendAt(data);
  await a.remember(fix);
  a.close?.();
  server.offline = false;
  server.calls.length = 0;

  const other = configAt(data, { apiKey: "other" });
  const backend = createKnowledgeBackend(other, "remote");
  await expect(backend.remember(fix)).rejects.toThrow(/another server or workspace/);
  await expect(backend.search({ query: "pool", limit: 1 })).rejects.toThrow(
    /another server or workspace/,
  );
  expect(() => backend.list!()).toThrow(/another API key/);
  backend.close?.();
  await expect(syncKnowledgeMirror(other)).rejects.toThrow(/another server or workspace/);
  // The same workspace id on another server is another workspace.
  await expect(
    syncKnowledgeMirror(configAt(data, { apiKey: "rotated", serverUrl: "http://127.0.0.1:2" })),
  ).rejects.toThrow(/another server or workspace/);
  // Only the workspace check reached the server; nothing was published.
  expect(server.calls.every((call) => call.op === "sync")).toBe(true);
  const mirror = mirrorAt(data);
  expect(mirror.listPending()).toHaveLength(1);
  mirror.close();
});

test("a rotated key for the same workspace keeps the mirror and sends its queue", async () => {
  const data = join(tempRoot(), "data");
  await syncKnowledgeMirror(configAt(data));
  server.offline = true;
  const before = backendAt(data);
  await before.remember(fix);
  before.close?.();

  const rotated = configAt(data, { apiKey: "rotated" });
  // Unconfirmed while the server is unreachable: refuse, and queue nothing.
  const backend = createKnowledgeBackend(rotated, "remote");
  await expect(backend.remember(fix)).rejects.toThrow(/could not confirm/);
  server.offline = false;
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);
  expect(await backend.syncPending!()).toMatchObject({ synced: 1, remaining: 0 });
  expect(backend.list!()).toHaveLength(1);
  backend.close?.();
});

test.each(["retract", "delete"] as const)("%s by the listed id reaches the server", async (op) => {
  const data = join(tempRoot(), "data");
  server.pages = [{ items: [feedNote("n1", 1)], hasMore: false }];
  await syncKnowledgeMirror(configAt(data));
  const backend = backendAt(data);
  const listed = backend.list!()[0]!.id;
  expect(listed).not.toBe("n1");

  // Unreachable: an error, and the note is still here to retry.
  server.offline = true;
  await expect(backend[op](listed)).rejects.toThrow(/nothing changed: fetch failed/);
  expect(backend.list!()).toHaveLength(1);

  server.offline = false;
  await backend[op](listed);
  expect(server.calls.find((call) => call.op === op)!.input.knowledgeId).toBe("n1");
  expect(backend.list!()).toEqual([]);
  // A note found by search but not mirrored here is withdrawn all the same.
  await expect(backend[op]("remote-1")).resolves.toMatchObject({ id: "remote-1" });
  backend.close?.();
});

test.each(["retract", "delete"] as const)(
  "%s of a note still queued offline never publishes it",
  async (op) => {
    const data = join(tempRoot(), "data");
    server.offline = true;
    const backend = backendAt(data);
    const { id } = await backend.remember(fix);
    await backend[op](id);
    const mirror = mirrorAt(data);
    expect(mirror.listPending()).toEqual([]);
    mirror.close();
    expect(backend.list!()).toEqual([]);
    backend.close?.();
  },
);

test("opening a synced note by its mirror id asks the server for its remote id", async () => {
  const data = join(tempRoot(), "data");
  server.pages = [{ items: [feedNote("n1", 1)], hasMore: false }];
  await syncKnowledgeMirror(configAt(data));
  const mirror = mirrorAt(data);
  const localId = mirror.localIdFor("n1");
  mirror.close();
  expect(localId).not.toBe("n1");
  const backend = backendAt(data);
  await backend.get(localId);
  expect(server.calls.find((call) => call.op === "get")!.input.id).toBe("n1");
  backend.close?.();
});

test("deleting a note drops queued links that point at it", async () => {
  const data = join(tempRoot(), "data");
  const mirror = mirrorAt(data);
  const from = await mirror.remember({ ...fix, title: "From" });
  const to = await mirror.remember({ ...fix, title: "To" });
  mirror.queuePending(
    "link",
    { fromKnowledgeId: from.id, toKnowledgeId: to.id },
    { knowledgeId: from.id },
  );
  await mirror.delete(to.id);
  expect(mirror.listPending()).toEqual([]);
  mirror.close();
});

test("only one flush can claim a queued write", () => {
  const data = join(tempRoot(), "data");
  const a = mirrorAt(data);
  const b = mirrorAt(data);
  const id = a.queuePending("remember", { title: "x" });
  expect(a.claimPending(id)).toBe(true);
  expect(b.claimPending(id)).toBe(false);
  a.close();
  b.close();
});

test.each(["retract", "delete"] as const)(
  "%s of a queued note also withdraws the copy a lost response left on the server",
  async (op) => {
    const data = join(tempRoot(), "data");
    const backend = backendAt(data);
    server.beforeReply = () => {
      throw new Error("socket hang up");
    };
    const { id, originId } = await backend.remember(fix);
    server.offline = true;
    await backend[op](id);

    // Until the server confirms the withdrawal, the page is not consumed.
    const page = { items: [feedNote("remote-1", 1, { originId })], hasMore: false };
    server.pages = [page];
    await expect(backend.sync!({})).rejects.toThrow(/fetch failed/);
    server.offline = false;
    await backend.sync!({});
    expect(server.calls.filter((call) => call.op === op)).toEqual([
      { op, input: { knowledgeId: "remote-1" } },
    ]);
    expect(backend.list!()).toEqual([]);
    backend.close?.();
  },
);

test.each(["retract", "delete"] as const)(
  "%s while another process is sending the note withdraws it once sent",
  async (op) => {
    const data = join(tempRoot(), "data");
    server.offline = true;
    const backend = backendAt(data);
    const { id } = await backend.remember(fix);
    server.offline = false;
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);
    const flushing = backendAt(data);
    server.beforeReply = () => backend[op](id);
    await flushing.syncPending!();
    expect(server.calls.map((call) => call.op)).toEqual(["remember", op]);
    expect(backend.list!()).toEqual([]);
    flushing.close?.();
    backend.close?.();
  },
);

test("retracting a note drops its queued revision, which would bring it back", async () => {
  const data = join(tempRoot(), "data");
  const backend = backendAt(data);
  const { id } = await backend.remember(fix);
  server.offline = true;
  await backend.revise({ ...fix, id, title: "Raise it more" });
  server.offline = false;
  await backend.retract(id);
  const mirror = mirrorAt(data);
  expect(mirror.listPending()).toEqual([]);
  mirror.close();
  backend.close?.();
});

test("an offline edit of a note a teammate retracted is dropped, not retried or revived", async () => {
  const data = join(tempRoot(), "data");
  const backend = backendAt(data);
  const { id } = await backend.remember(fix);
  server.offline = true;
  await backend.revise({ ...fix, id, title: "Raise it more" });
  server.offline = false;
  server.item = { ...server.item, status: "retracted" };
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);
  const result = await syncKnowledgeMirror(configAt(data));
  expect(result).toMatchObject({ pushed: 0, remaining: 0 });
  expect(result!.warnings).toEqual([expect.stringContaining("was retracted")]);
  expect(backend.list!()).toEqual([]);
  // The edit's text is not lost: it stays in this machine's history.
  const mirror = mirrorAt(data);
  const detail = await mirror.get(mirror.localIdFor(id));
  expect(detail.item.status).toBe("retracted");
  expect(detail.history!.map((row) => row.title)).toContain("Raise it more");
  mirror.close();
  backend.close?.();
});

test.each([false, true])(
  "revising a retracted note is an error and queues nothing (offline: %s)",
  async (offline) => {
    const data = join(tempRoot(), "data");
    const backend = backendAt(data);
    const { id } = await backend.remember(fix);
    server.item = { ...server.item, status: "retracted" };
    if (offline) await backend.retract(id);
    server.offline = offline;
    await expect(backend.revise({ ...fix, id })).rejects.toThrow(/was retracted/);
    expect(backend.list!()).toEqual([]);
    const mirror = mirrorAt(data);
    expect(mirror.listPending()).toEqual([]);
    mirror.close();
    backend.close?.();
  },
);

test("a write that loses the mirror to another workspace mid-flight leaves nothing in it", async () => {
  const data = join(tempRoot(), "data");
  const loser = createKnowledgeBackend(configAt(data, { apiKey: "other" }), "remote");
  server.beforeReply = () => syncKnowledgeMirror(configAt(data));
  // It was published to its own workspace, so it is a success, not an error.
  await expect(loser.remember(fix)).resolves.toMatchObject({ id: "remote-1" });
  loser.close?.();
  // Same when the write failed and would have been queued.
  const again = join(tempRoot(), "data");
  const offline = createKnowledgeBackend(configAt(again, { apiKey: "other" }), "remote");
  server.beforeReply = async () => {
    await syncKnowledgeMirror(configAt(again));
    throw new Error("socket hang up");
  };
  await expect(offline.remember(fix)).rejects.toThrow(/another server or workspace/);
  offline.close?.();
  for (const dir of [data, again]) {
    const mirror = mirrorAt(dir);
    expect(mirror.list()).toEqual([]);
    expect(mirror.listPending()).toEqual([]);
    mirror.close();
  }
});

test("a delete the server accepted succeeds even if a second key took over the mirror", async () => {
  const data = join(tempRoot(), "data");
  server.pages = [{ items: [feedNote("n1", 1)], hasMore: false }];
  await syncKnowledgeMirror(configAt(data));
  const backend = backendAt(data);
  server.beforeReply = () => syncKnowledgeMirror(configAt(data, { apiKey: "rotated" }));
  await backend.delete("n1");
  backend.close?.();
  const mirror = mirrorAt(data);
  expect(mirror.list()).toEqual([]);
  mirror.close();
});
