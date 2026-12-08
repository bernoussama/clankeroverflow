import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Command } from "commander";
import { afterEach, describe, expect, test, vi } from "vitest";

import { personalKnowledgeDbPath } from "../dream/paths";
import { resolveConfig } from "../mcp/config";
import { LocalKnowledgeBackend } from "../mcp/knowledge";
import { registerMemoryTools } from "../mcp/memory-tools";
import { registerMemoryCommands } from "./commands";
import { mergeLayers, openPersonalBackend } from "./layers";
import { promoteNotes } from "./promote";

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function tempHome() {
  const home = mkdtempSync(join(tmpdir(), "clanker-memory-"));
  directories.push(home);
  mkdirSync(dirname(personalKnowledgeDbPath(home)), { recursive: true });
  return home;
}

const note = (title: string) => ({
  kind: "fact" as const,
  title,
  content: { answer: title },
  sourceDigest: `sha256:${title}`,
});

describe("layered search", () => {
  test("labels layers, prefers team on ties, and hides promoted duplicates", () => {
    const base = { workspaceId: "w" } as never;
    const item = (id: string, originId?: string) => ({ ...base, id, originId: originId ?? null });
    const merged = mergeLayers(
      [item("t1"), item("t2", "personal:p2")] as never,
      [item("p1"), item("p2")] as never,
      10,
    );
    expect(merged.map((entry) => [entry.id, entry.layer])).toEqual([
      ["t1", "team"],
      ["p1", "personal"],
      ["t2", "team"],
    ]);
  });

  test("search_memory and get_memory span both stores; a missing personal store is team only", async () => {
    const home = tempHome();
    const team = new LocalKnowledgeBackend({ dbPath: join(home, "team.sqlite") });
    const teamNote = await team.remember(note("shared cache invalidation rule"));

    async function connect() {
      const server = new McpServer({ name: "t", version: "1" });
      registerMemoryTools({
        server,
        home,
        personalRepo: "/work/app",
        knowledgeBackend: team,
        knowledgeBackendForSource: () => ({ backend: team }),
        logger: { error() {} },
        sanitizeForLog: String,
      });
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "c", version: "1" });
      await server.connect(b);
      await client.connect(a);
      return client;
    }

    const client = await connect();
    const noPersonal = (await client.callTool({
      name: "search_memory",
      arguments: { query: "cache invalidation" },
    })) as { structuredContent: { items: Array<{ id: string; layer: string }> } };
    expect(noPersonal.structuredContent.items).toMatchObject([{ id: teamNote.id, layer: "team" }]);

    const personal = openPersonalBackend(home);
    const inRepo = { scope: "repository" as const, repositoryId: "/work/app" };
    const personalNote = await personal.remember({
      ...note("personal cache invalidation habit"),
      ...inRepo,
    });
    const otherRepo = await personal.remember({
      ...note("other repo cache invalidation habit"),
      scope: "repository",
      repositoryId: "/work/other",
    });
    personal.close();

    const both = (await client.callTool({
      name: "search_memory",
      arguments: { query: "cache invalidation" },
    })) as { structuredContent: { items: Array<{ id: string; layer: string }> } };
    expect(both.structuredContent.items.map((entry) => [entry.id, entry.layer]).sort()).toEqual(
      [
        [teamNote.id, "team"],
        [personalNote.id, "personal"],
      ].sort(),
    );

    const fetched = (await client.callTool({
      name: "get_memory",
      arguments: { id: personalNote.id },
    })) as { structuredContent: { layer: string } };
    expect(fetched.structuredContent.layer).toBe("personal");
    const foreign = (await client.callTool({
      name: "get_memory",
      arguments: { id: otherRepo.id },
    })) as {
      isError?: boolean;
    };
    expect(foreign.isError).toBe(true);
    await client.close();
    team.close();
  });
});

describe("promotion", () => {
  test("promoting twice returns the same team entry and links the personal note", async () => {
    const home = tempHome();
    const personal = openPersonalBackend(home);
    const team = new LocalKnowledgeBackend({ dbPath: join(home, "team.sqlite") });
    const created = await personal.remember(note("deploys need the migrate step"));

    const [first] = await promoteNotes({ personal, team, ids: [created.id] });
    const [second] = await promoteNotes({ personal, team, ids: [created.id] });
    expect(first).toMatchObject({ ok: true, reused: false });
    expect(second).toMatchObject({ ok: true });
    expect(second.ok && first.ok && second.teamId).toBe(first.ok && first.teamId);
    expect(personal.promotedTo(created.id)).toBe(first.ok ? first.teamId : null);

    const teamEntry = await team.get(first.ok ? first.teamId : "");
    expect(teamEntry.item).toMatchObject({
      originId: `personal:${created.id}`,
      title: "deploys need the migrate step",
      status: "provisional",
    });
    const [missing] = await promoteNotes({ personal, team, ids: ["nope"] });
    expect(missing).toMatchObject({ ok: false });
    personal.close();
    team.close();
  });

  test("`memory promote` refuses in local mode and exits non-zero", async () => {
    const home = tempHome();
    const config = resolveConfig(
      { CLANKER_MODE: "local" },
      { configPath: join(home, "config.json"), home },
    );
    const program = new Command().exitOverride();
    registerMemoryCommands(program, { resolveConfig: () => config, home: () => home });
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(program.parseAsync(["node", "clanker", "memory", "promote", "x"])).rejects.toThrow(
      "exit",
    );
    expect(exit).toHaveBeenCalledWith(1);
    expect(error.mock.calls.join(" ")).toContain("remote mode");
  });

  test("never sends the local repo path: maps to the configured repository id or workspace scope", async () => {
    const home = tempHome();
    const personal = openPersonalBackend(home);
    const created = await personal.remember({
      ...note("local path note"),
      scope: "repository",
      repositoryId: "/home/someone/src/app",
    });
    const sent: Array<{ scope?: string; repositoryId?: string }> = [];
    const team = {
      remember: async (input: { scope?: string; repositoryId?: string }) => {
        sent.push({ scope: input.scope, repositoryId: input.repositoryId });
        return { id: `t${sent.length}`, revision: 1, status: "provisional" };
      },
    } as never;
    await promoteNotes({ personal, team, ids: [created.id], repositoryId: "repo-team-1" });
    await promoteNotes({ personal, team, ids: [created.id], repositoryId: "" });
    expect(sent).toEqual([
      { scope: "repository", repositoryId: "repo-team-1" },
      { scope: "workspace", repositoryId: undefined },
    ]);
    personal.close();
  });
});
