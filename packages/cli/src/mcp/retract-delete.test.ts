import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { LocalKnowledgeBackend } from "./knowledge";

function pageItem(id: string, title: string, seq: number) {
  return {
    id,
    workspaceId: "team-a",
    scope: "workspace" as const,
    repositoryId: null,
    kind: "fact" as const,
    status: "provisional" as const,
    title,
    summary: null,
    currentRevision: 1,
    sourceDigest: "sha256:sync",
    sourceRef: null,
    sourceValidity: "unknown" as const,
    sourceObservedAt: null,
    sourceValidUntil: null,
    updatedAt: "2026-01-01T00:00:00Z",
    stale: false,
    deletedAt: null,
    seq,
    reuseRecommendation: "candidate" as const,
  };
}

describe("local retract, delete, and operation idempotency", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });

  function backend() {
    const directory = mkdtempSync(join(tmpdir(), "clanker-retract-"));
    directories.push(directory);
    return new LocalKnowledgeBackend({
      dbPath: join(directory, "knowledge.sqlite"),
      workspaceId: "team-a",
    });
  }

  async function remember(local: LocalKnowledgeBackend, title = "Retractable knowledge") {
    return local.remember({
      kind: "fact",
      title,
      content: { detail: "content body" },
      sourceDigest: "sha256:abc",
    });
  }

  test("retract hides an item from retrieval while keeping its history", async () => {
    const local = backend();
    const item = await remember(local);
    await local.retract(item.id);

    // Retrieval never serves a retracted item...
    await expect(local.search({ query: "Retractable", limit: 5 })).resolves.toEqual([]);
    // ...but the management path can still inspect it.
    const detail = await local.get(item.id);
    expect(detail.item).toMatchObject({ id: item.id, status: "retracted" });
    expect(detail.history).toHaveLength(1);
    local.close();
  });

  test("delete purges content and revisions, keeping a queryable tombstone only in sync", async () => {
    const local = backend();
    const item = await remember(local);
    const result = await local.delete(item.id);
    expect(result).toEqual({ id: item.id, deleted: true });

    await expect(local.get(item.id)).rejects.toThrow(/not found/);
    await expect(local.search({ query: "Retractable", limit: 5 })).resolves.toEqual([]);
    local.close();
  });

  test("the same operation ID replays the original result", async () => {
    const local = backend();
    const input = {
      kind: "fact" as const,
      title: "Idempotent capture",
      content: {},
      sourceDigest: "sha256:idem",
      originId: "origin:1",
      operationId: "op_local_0001",
    };
    const first = await local.remember(input);
    const replay = await local.remember(input);
    expect(replay).toMatchObject({ id: first.id, revision: first.revision });
    local.close();
  });

  test("sync pages apply atomically with out-of-order protection", async () => {
    const local = backend();
    expect(local.lastSyncSeq()).toBe(0);

    local.applySyncPage([pageItem("remote-1", "Newer knowledge", 5)]);
    expect(local.lastSyncSeq()).toBe(5);

    // A delayed page carrying an older position is skipped entirely.
    local.applySyncPage([pageItem("remote-0", "Older knowledge", 2)]);
    expect(local.lastSyncSeq()).toBe(5);
    await expect(local.search({ query: "Older", limit: 5 })).resolves.toEqual([]);
    await expect(local.search({ query: "Newer", limit: 5 })).resolves.toHaveLength(1);
    local.close();
  });

  test("explicit incompatibility blocks reuse without quarantining", async () => {
    const local = backend();
    const item = await local.remember({
      kind: "fix",
      title: "Windows-only registry fix",
      content: { platform: "win32" },
      sourceDigest: "sha256:win",
      incompatible: true,
    });
    const results = await local.search({ query: "Windows registry fix", limit: 5 });
    const found = results.find((row) => row.id === item.id);
    expect(found).toBeDefined();
    expect(found!.reuseRecommendation).toBe("abstain");
    expect(found!.status).toBe("provisional");
    local.close();
  });

  test("failed outbox operations back off before the next attempt", async () => {
    const local = backend();
    // A fresh claim backs off after one failure; the second immediate flush
    // must skip it instead of hammering the server.
    expect(local.outboxBackoffMs(0)).toBe(1_000);
    expect(local.outboxBackoffMs(1)).toBe(2_000);
    expect(local.outboxBackoffMs(20)).toBe(5 * 60_000);
    local.close();
  });

  test("the same operation ID with different content conflicts", async () => {
    const local = backend();
    await local.remember({
      kind: "fact",
      title: "First",
      content: {},
      sourceDigest: "sha256:1",
      operationId: "op_local_0002",
    });
    await expect(
      local.revise({
        id: "whatever",
        kind: "fact",
        title: "Different content",
        content: {},
        sourceDigest: "sha256:2",
        operationId: "op_local_0002",
      }),
    ).rejects.toThrow(/already used with different content/);
    local.close();
  });
});
