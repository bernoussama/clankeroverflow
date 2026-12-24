import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { resolveConfig } from "./config";
import { createMcpServer } from "./server";

describe("memory tool surface", () => {
  const directories: string[] = [];
  let fetchMock: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // Deterministic offline transport: capture, retrieval, correction, and
    // outcome recording must all work against the local mirror with the
    // remote publication queued.
    fetchMock = vi.spyOn(global, "fetch").mockRejectedValue(new TypeError("offline"));
  });

  afterEach(() => {
    fetchMock.mockRestore();
  });

  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });

  async function harness() {
    const configDir = mkdtempSync(join(tmpdir(), "clanker-memory-tools-"));
    directories.push(configDir);
    const config = resolveConfig(
      {},
      { configPath: join(configDir, "config.json"), home: configDir },
    );
    const server = createMcpServer(config);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "memory-tools-test", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const callTool = async (name: string, args: Record<string, unknown>) => {
      const result = (await client.callTool({ name, arguments: args })) as {
        structuredContent?: unknown;
      };
      return result;
    };
    return { callTool, close: () => client.close() };
  }

  test("remember, search, revise, record outcome, and retract through production paths", async () => {
    const h = await harness();
    try {
      // Capture: new memories are provisional and cite no asserted trust.
      const remembered = await h.callTool("remember_memory", {
        kind: "fix",
        title: "Preview port collides after fuser cleanup",
        content: { fix: "bind port 0", code: "EADDRINUSE" },
        source_digest: "sha256:test-evidence",
        operation_id: "mem-tool-op-0001",
      });
      const rememberedContent = remembered.structuredContent as {
        id: string;
        revision: number;
        status: string;
      };
      expect(rememberedContent).toMatchObject({ revision: 1, status: "provisional" });

      // Replay with the same operation ID returns the same memory.
      const replay = await h.callTool("remember_memory", {
        kind: "fix",
        title: "Preview port collides after fuser cleanup",
        content: { fix: "bind port 0", code: "EADDRINUSE" },
        source_digest: "sha256:test-evidence",
        operation_id: "mem-tool-op-0001",
      });
      expect((replay.structuredContent as { id: string }).id).toBe(rememberedContent.id);

      // Retrieval surfaces it with a recommendation.
      const search = await h.callTool("search_memory", {
        query: "preview port collides",
        limit: 5,
      });
      const items = (
        search.structuredContent as {
          items: Array<{ id: string; reuseRecommendation: string }>;
        }
      ).items;
      expect(items.some((item) => item.id === rememberedContent.id)).toBe(true);

      // Correction: a guarded revision.
      const revised = await h.callTool("revise_memory", {
        memory_id: rememberedContent.id,
        expected_revision: 1,
        kind: "fix",
        title: "Preview port collides after fuser cleanup",
        content: { fix: "wait for TIME_WAIT, then bind port 0" },
        source_digest: "sha256:test-evidence-2",
      });
      expect((revised.structuredContent as { revision: number }).revision).toBe(2);

      // Outcome: a real conflict quarantines the memory.
      const outcome = await h.callTool("record_memory_outcome", {
        memory_id: rememberedContent.id,
        episode_id: "episode-conflict",
        conflict: true,
        conflict_reason: "The fix does not hold on the preview runner.",
      });
      expect(outcome.structuredContent).toMatchObject({ status: "disputed", quarantined: true });

      // Quarantined memories stop being retrieved.
      const searchAfterConflict = await h.callTool("search_memory", {
        query: "preview port collides",
        limit: 5,
      });
      expect((searchAfterConflict.structuredContent as { items: unknown[] }).items).toEqual([]);

      // Ownership: retract keeps the record but marks it retracted.
      const retracted = await h.callTool("retract_memory", {
        memory_id: rememberedContent.id,
        mode: "retract",
      });
      expect(retracted.structuredContent).toMatchObject({ status: "retracted" });
    } finally {
      h.close();
    }
  });
});
