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
};

vi.mock("./trpc", () => ({
  createTrpcClient: () => ({
    knowledge: {
      remember: {
        mutate: async (input: Record<string, unknown>) => {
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
          server.calls.push({ op: "revise", input });
          if (input.codeAnchors) server.item = { ...server.item, codeAnchors: input.codeAnchors };
          return { id: "remote-1", revision: 2, status: "provisional", reuseRecommendation: "candidate" };
        },
      },
      search: { query: async () => (server.item ? [server.item] : []) },
    },
  }),
}));

const { createKnowledgeBackend } = await import("./knowledge");
const { anchorFiles } = await import("./code-anchors");

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  server.calls.length = 0;
  server.item = null;
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const backendAt = (dir: string) =>
  createKnowledgeBackend(
    {
      mode: "remote",
      serverUrl: "http://127.0.0.1:1",
      apiKey: "test",
      workspaceId: "w",
      installationId: "agent",
      repositoryId: "",
      localDbPath: join(dir, "mirror.sqlite"),
    } as never,
    "remote",
  );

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
