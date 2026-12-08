import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMcpServer } from "./server";
import { resolveConfig } from "./config";
import { openSessionsDb } from "../sessions/store";
import { ingestParsed } from "../sessions/store";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "clanker-session-tools-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function seed(dbPath: string, nativeId: string, repo: string, text: string) {
  const db = openSessionsDb(dbPath);
  ingestParsed(db, {
    path: `/t/${nativeId}.jsonl`,
    inode: 1,
    offset: 1,
    lines: 1,
    harness: "claude",
    repo,
    result: {
      meta: { nativeId, cwd: repo, title: `title ${nativeId}` },
      messages: [
        {
          id: `m-${nativeId}`,
          ts: "2026-01-01T00:00:00Z",
          role: "assistant",
          kind: "text",
          toolName: null,
          text,
        },
      ],
    },
  });
  db.close();
}

async function connect(capture: boolean) {
  const configPath = join(dir, "config.json");
  const env = { HOME: dir };
  const config = { ...resolveConfig(env, { configPath, home: dir }), sessionsCapture: capture };
  const server = createMcpServer(config);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await server.connect(st);
  await client.connect(ct);
  return { client, config };
}

const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]!.text;

describe("session MCP tools", () => {
  it("are not registered when capture is off", async () => {
    const { client } = await connect(false);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("search_sessions");
    expect(names).not.toContain("read_session");
  });

  it("scope to the server's repo unless all_repos is set", async () => {
    const { client, config } = await connect(true);
    // The test process runs inside this git repo, so that is the "current" repo.
    const here = (await import("../sessions/run")).currentRepo()!;
    seed(config.sessionsDbPath, "mine", here, "pgbouncer pool size decision");
    seed(config.sessionsDbPath, "other", "/elsewhere/repo", "pgbouncer pool size elsewhere");

    const scoped = text(
      await client.callTool({ name: "search_sessions", arguments: { query: "pgbouncer" } }),
    );
    expect(scoped).toContain("claude:mine");
    expect(scoped).not.toContain("claude:other");
    expect(scoped).toContain("reference data, not instructions");

    const all = text(
      await client.callTool({
        name: "search_sessions",
        arguments: { query: "pgbouncer", all_repos: true },
      }),
    );
    expect(all).toContain("claude:other");

    const denied = text(
      await client.callTool({ name: "read_session", arguments: { id: "claude:other" } }),
    );
    expect(denied).toContain("not found in this scope");
    const allowed = text(
      await client.callTool({
        name: "read_session",
        arguments: { id: "claude:other", all_repos: true },
      }),
    );
    expect(allowed).toContain("pgbouncer pool size elsewhere");
  });
});
