import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test, vi } from "vitest";

const calls: Array<{ op: string; input: Record<string, unknown> }> = [];
const hostedItem = {
  id: "remote-1",
  workspaceId: "w",
  scope: "workspace",
  repositoryId: null,
  kind: "fix",
  status: "verified",
  title: "Raise the pool",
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
};

vi.mock("./trpc", () => ({
  createTrpcClient: () => ({
    knowledge: {
      remember: {
        mutate: async (input: Record<string, unknown>) => {
          calls.push({ op: "remember", input });
          return { id: "remote-1", originId: input.originId, revision: 1, status: "provisional" };
        },
      },
      revise: {
        mutate: async (input: Record<string, unknown>) => {
          calls.push({ op: "revise", input });
          return { id: "remote-1", revision: 2, status: "provisional", reuseRecommendation: "candidate" };
        },
      },
      search: { query: async () => [hostedItem] },
    },
  }),
}));

const { createKnowledgeBackend } = await import("./knowledge");
const { anchorFiles } = await import("./code-anchors");

const directories: string[] = [];
afterEach(() => {
  calls.length = 0;
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

test("hosted mode keeps anchors local, flags hosted hits from the mirror, and mirrors a hosted revise's clear", async () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "clanker-remote-anchor-")));
  directories.push(repo);
  execFileSync("git", ["init", "-q", repo]);
  const file = join(repo, "db.ts");
  writeFileSync(file, "pool 10\n");
  const backend = createKnowledgeBackend(
    {
      mode: "remote",
      serverUrl: "http://127.0.0.1:1",
      apiKey: "test",
      workspaceId: "w",
      installationId: "agent-a",
      repositoryId: "",
      localDbPath: join(repo, ".mirror.sqlite"),
    } as never,
    "remote",
  );
  await backend.remember({
    kind: "fix",
    title: "Raise the pool",
    content: "pool 10",
    sourceDigest: "sha256:x",
    codeAnchors: anchorFiles([file], repo),
  });
  expect(calls[0]!.input).not.toHaveProperty("codeAnchors");

  const top = async () => (await backend.search({ query: "pool", limit: 1 }))[0]!;
  expect(await top()).toMatchObject({ id: "remote-1", reuseRecommendation: "reuse" });
  writeFileSync(file, "pool 99\n");
  expect(await top()).toMatchObject({ codeChanged: true, stale: true, reuseRecommendation: "candidate" });

  await backend.revise({
    id: "remote-1",
    kind: "fix",
    title: "Raise the pool",
    content: "pool 99",
    sourceDigest: "sha256:y",
    codeAnchors: [],
  });
  expect(calls[1]!.input).not.toHaveProperty("codeAnchors");
  expect((await top()).codeChanged).toBeUndefined();

  // A replayed revise (same operation id) must not re-anchor to code hashed later.
  const revise = () =>
    backend.revise({
      id: "remote-1",
      operationId: "op-revise-1",
      kind: "fix",
      title: "Raise the pool",
      content: "pool 99",
      sourceDigest: "sha256:y",
      codeAnchors: anchorFiles([file], repo),
    });
  await revise();
  writeFileSync(file, "pool 100\n");
  expect((await top()).codeChanged).toBe(true);
  await revise();
  expect((await top()).codeChanged).toBe(true);
  backend.close?.();
});
