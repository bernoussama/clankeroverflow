import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Hono } from "hono";
import { Pool } from "pg";
import { vi } from "vitest";

import type { ServerConfig } from "../src/mcp/config";

/**
 * The hosted service as deployed (Hono, Better Auth keys, the tRPC router, a
 * migrated Postgres) and any number of simulated machines around it. A machine
 * has its own mirror database, network and git clones; an agent is a real MCP
 * client session on one of them.
 */

const SERVER = "http://sync.test";
const cliEntry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const baseUrl =
  process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/clankeroverflow";
const databaseUrl = (name: string) =>
  Object.assign(new URL(baseUrl), { pathname: `/${name}` }).href;

export async function databaseReachable() {
  const pool = new Pool({ connectionString: baseUrl, max: 1, connectionTimeoutMillis: 5_000 });
  try {
    await pool.query("SELECT 1");
    return true;
  } catch (error) {
    // CI provides a database, so there a missing one is a failure, not a skip.
    if (process.env.REQUIRE_DATABASE) throw error;
    console.warn(`[sync e2e] database unreachable, skipping: ${String(error)}`);
    return false;
  } finally {
    await pool.end();
  }
}

export type Note = {
  item: {
    id: string;
    title: string;
    status: string;
    currentRevision: number;
    codeChanged?: boolean;
    layer?: string;
  };
  content: unknown;
  history?: Array<{ revision: number; content?: unknown; title: string }>;
  links?: Array<{ linkType: string; fromKnowledgeId: string; toKnowledgeId: string }>;
};

export async function startService() {
  // The env module reads process.env when DATABASE_URL is set, before import.
  const name = `sync_e2e_${Date.now()}_${randomBytes(3).toString("hex")}`;
  const admin = new Pool({ connectionString: databaseUrl("postgres"), max: 1 });
  await admin.query(`CREATE DATABASE "${name}"`);
  vi.stubEnv("DATABASE_URL", databaseUrl(name));
  vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-test-secret-test-secret");
  vi.stubEnv("BETTER_AUTH_URL", SERVER);
  vi.stubEnv("CORS_ORIGIN", "http://localhost:3001");
  vi.stubEnv("GITHUB_CLIENT_ID", "test");
  vi.stubEnv("GITHUB_CLIENT_SECRET", "test");

  const { schema } = await import("@clankeroverflow/db");
  const { createAuth } = await import("@clankeroverflow/auth");
  const { createContext } = await import("@clankeroverflow/api/context");
  const { t } = await import("@clankeroverflow/api/index");
  const { appRouter } = await import("@clankeroverflow/api/routers/index");
  const { createMcpServer } = await import("../src/mcp/server");
  const { syncKnowledgeMirror } = await import("../src/memory/team-index");
  const { LocalKnowledgeBackend } = await import("../src/mcp/knowledge");

  const pool = new Pool({ connectionString: databaseUrl(name), max: 8 });
  const db = drizzle(pool, { schema });
  await migrate(db, {
    migrationsFolder: fileURLToPath(new URL("../../db/src/migrations", import.meta.url)),
  });

  const app = new Hono<{ Variables: { auth: unknown; db: unknown } }>();
  app.all("/trpc/*", async (c) => {
    // One connection per request, like production: a query outside its
    // transaction would deadlock here too.
    const connection = await pool.connect();
    try {
      const requestDb = drizzle(connection, { schema });
      c.set("db", requestDb);
      c.set("auth", createAuth(requestDb as never));
      return await fetchRequestHandler({
        endpoint: "/trpc",
        req: c.req.raw,
        router: appRouter,
        createContext: () => createContext({ context: c as never }) as never,
      });
    } finally {
      connection.release();
    }
  });

  /** Requests from these keys fail before reaching the server. */
  const offline = new Set<string>();
  /** The next request for this procedure is processed, but its reply is lost. */
  const lostReplies = new Map<string, string>();
  vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const request = new Request(url, init);
    if (!request.url.startsWith(serverUrl)) throw new Error(`unexpected request to ${request.url}`);
    const key = request.headers.get("x-clanker-api-key") ?? "";
    if (offline.has(key)) throw new TypeError("fetch failed");
    const response = await app.fetch(request);
    const lost = lostReplies.get(key);
    if (lost && request.url.includes(lost)) {
      lostReplies.delete(key);
      await response.text();
      throw new TypeError("fetch failed: connection reset");
    }
    return response;
  });

  /** The same service on a real port, for agents that run as separate processes. */
  const http = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const response = await app.fetch(
      new Request(`${SERVER}${req.url}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      }),
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const serverUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

  const root = realpathSync(mkdtempSync(join(tmpdir(), "clanker-sync-")));
  const home = join(root, "home");
  mkdirSync(home);
  vi.stubEnv("HOME", home);
  let cwd = root;
  vi.spyOn(process, "cwd").mockImplementation(() => cwd);
  const closers: Array<() => Promise<void>> = [];

  /** A signed-in person, as the dashboard sees them. */
  async function person(id: string) {
    const now = new Date();
    await db.insert(schema.user).values({
      id,
      name: id,
      email: `${id}@example.invalid`,
      emailVerified: false,
      createdAt: now,
      updatedAt: now,
    });
    return t.createCallerFactory(appRouter)({
      auth: createAuth(db as never),
      db,
      session: { user: { id } },
      apiKey: null,
    } as never);
  }
  type Person = Awaited<ReturnType<typeof person>>;

  async function machine(owner: Person, label: string, workspaceId?: string) {
    const { key } = await owner.workspace.createKey({ name: label, workspaceId });
    const dir = join(root, label);
    mkdirSync(dir, { recursive: true });
    const newConfig = (): ServerConfig => ({
      mode: "remote",
      configPath: join(dir, "config.json"),
      hasPersistedConfig: true,
      localDbPath: join(dir, "mirror.sqlite"),
      migrationWarnings: [],
      serverUrl,
      webUrl: serverUrl,
      workspaceUrl: serverUrl,
      workspaceId: "",
      installationId: label,
      installationCredential: "",
      repositoryId: "",
      apiKey: key,
      sessionsCapture: false,
      sessionsIgnoreCwds: [],
      sessionsDbPath: join(dir, "sessions.db"),
      dream: {
        enabled: false,
        agent: "auto",
        model: "",
        minNewMessages: 200,
        minIntervalHours: 6,
      },
    });
    return {
      key,
      dir,
      config: newConfig,
      /**
       * An agent session; `at` is the checkout it works in. With `process`, its
       * MCP server runs as its own process, the way agents start it.
       */
      async agent(at = dir, options: { process?: boolean } = {}) {
        const client = new Client({ name: "agent", version: "1" });
        if (options.process) {
          await client.connect(
            new StdioClientTransport({
              command: process.execPath,
              args: ["--import", createRequire(import.meta.url).resolve("tsx"), cliEntry, "mcp"],
              cwd: at,
              stderr: "ignore",
              env: {
                PATH: process.env.PATH!,
                HOME: home,
                CLANKER_MODE: "remote",
                CLANKER_API_KEY: key,
                CLANKER_LOCAL_DB: join(dir, "mirror.sqlite"),
                CLANKER_SERVER_URL: serverUrl,
              },
            }),
          );
        } else {
          const [a, b] = InMemoryTransport.createLinkedPair();
          await Promise.all([createMcpServer(newConfig()).connect(a), client.connect(b)]);
        }
        closers.push(() => client.close());
        const call = async (tool: string, args: Record<string, unknown>) => {
          cwd = at;
          const result = await client.callTool({ name: tool, arguments: args });
          if (result.isError)
            throw new Error((result.content as Array<{ text: string }>)[0]?.text ?? "tool failed");
          return result.structuredContent as any;
        };
        const body = (text: string, extra: Record<string, unknown>) => ({
          kind: "fix",
          title: text,
          content: text,
          source_digest: "sha256:test",
          ...extra,
        });
        return {
          call,
          remember: (text: string, extra: Record<string, unknown> = {}): Promise<{ id: string }> =>
            call("remember_memory", body(text, extra)),
          revise: (
            id: string,
            text: string,
            extra: Record<string, unknown> = {},
          ): Promise<{ id: string; revision: number }> =>
            call("revise_memory", body(text, { memory_id: id, ...extra })),
          get: async (id: string): Promise<Note> => {
            const note = await call("get_memory", { id });
            return { ...note, content: note.content ?? note.revision.content };
          },
          search: async (query: string): Promise<Note["item"][]> =>
            (await call("search_memory", { query, limit: 20 })).items,
        };
      },
      /** `clanker sync`, without waiting out the retry backoff. */
      async sync() {
        const db = new LocalKnowledgeBackend({
          dbPath: join(dir, "mirror.sqlite"),
          workspaceId: "local",
        });
        (db as any).db.exec(
          "UPDATE knowledge_pending_queue SET attempts = 0 WHERE status = 'failed'",
        );
        db.close();
        cwd = dir;
        return (await syncKnowledgeMirror(newConfig()))!;
      },
      offline: () => void offline.add(key),
      online: () => void offline.delete(key),
      loseReplyTo: (procedure: string) => void lostReplies.set(key, procedure),
      /** Live notes in this machine's mirror, by hosted id. */
      mirror() {
        const store = new LocalKnowledgeBackend({
          dbPath: join(dir, "mirror.sqlite"),
          workspaceId: "local",
        });
        try {
          return (store as any).db
            .prepare(
              `SELECT k.remote_id AS id, k.title, k.status, k.current_revision AS revision, r.content
                 FROM knowledge k JOIN knowledge_revision r
                   ON r.knowledge_id = k.id AND r.revision = k.current_revision
                WHERE k.deleted_at IS NULL ORDER BY k.remote_id`,
            )
            .all() as Array<{
            id: string;
            title: string;
            status: string;
            revision: number;
            content: string;
          }>;
        } finally {
          store.close();
        }
      },
      clone(name: string, from: string, remote: string) {
        const at = join(dir, name);
        git(root, "clone", "-q", from, at);
        git(at, "remote", "set-url", "origin", remote);
        return at;
      },
    };
  }

  return {
    db,
    pool,
    root,
    schema,
    person,
    machine,
    sql,
    async stop() {
      for (const close of closers) await close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      http.closeAllConnections();
      http.close();
      await pool.end();
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export type Service = Awaited<ReturnType<typeof startService>>;
export type Machine = Awaited<ReturnType<Service["machine"]>>;
export type Agent = Awaited<ReturnType<Machine["agent"]>>;

export function git(cwd: string, ...args: string[]) {
  return execFileSync(
    "git",
    ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { encoding: "utf8" },
  ).trim();
}
