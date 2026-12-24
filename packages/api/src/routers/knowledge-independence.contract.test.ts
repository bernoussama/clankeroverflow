import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { randomBytes } from "node:crypto";
import { fileURLToPath, URL as NodeURL } from "node:url";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { schema } from "@clankeroverflow/db";

import { t } from "../index";
import { appRouter } from "./index";

/**
 * Verification independence (Postgres): a note is verified only by a decisive
 * use from an installation other than its authenticated author. A spoofed
 * sourceRef must not change that. Skips when Postgres is unreachable.
 */

const createCaller = t.createCallerFactory(appRouter);
const baseUrl =
  process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/clankeroverflow";

async function databaseReachable() {
  const pool = new Pool({ connectionString: baseUrl, max: 1, connectionTimeoutMillis: 5_000 });
  try {
    await pool.query("SELECT 1");
    return true;
  } catch {
    return false;
  } finally {
    await pool.end();
  }
}

const reachable = await databaseReachable();

describe.skipIf(!reachable)("knowledge verification independence (Postgres)", () => {
  let adminPool: Pool;
  let pool: Pool;
  let dbName: string;
  const workspaceId = "ws_independence";

  beforeAll(async () => {
    const adminUrl = new NodeURL(baseUrl);
    adminUrl.pathname = "/postgres";
    adminPool = new Pool({ connectionString: adminUrl.toString() });
    dbName = `knowledge_independence_${Date.now()}_${randomBytes(3).toString("hex")}`;
    await adminPool.query(`CREATE DATABASE "${dbName}"`);
    const testUrl = new NodeURL(baseUrl);
    testUrl.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: testUrl.toString() });
    const db = drizzle(pool, { schema });
    await migrate(db, {
      migrationsFolder: fileURLToPath(new NodeURL("../../../db/src/migrations", import.meta.url)),
    });
    await db.insert(schema.workspace).values({ id: workspaceId, slug: dbName, name: dbName });
    await db.insert(schema.user).values({
      id: "user-independence",
      name: "Independence",
      email: `${dbName}@example.invalid`,
      emailVerified: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  });

  afterAll(async () => {
    await pool?.end();
    if (adminPool) {
      await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}"`);
      await adminPool.end();
    }
  });

  const as = (installationId: string) =>
    createCaller({
      auth: null,
      db: drizzle(pool, { schema }),
      session: null,
      apiKey: { id: installationId, referenceId: "user-independence" },
      installationId,
      workspaceId,
    } as never);

  // Procedure outputs are untyped (`unknown`) through this caller; name the fields asserted on.
  const use = (installation: string, knowledgeId: string) =>
    as(installation).knowledge.recordUse({
      knowledgeId,
      episodeId: `episode-${installation}`,
      outcome: "decisive",
      appliedSummary: "applied the fix",
      verificationEvidence: { ok: true },
      verificationLevel: "high",
    }) as Promise<{ promoted: boolean; status: string }>;

  const remember = (installation: string, title: string, sourceRef?: string) =>
    as(installation).knowledge.remember({
      kind: "fact",
      title,
      content: { body: title },
      sourceDigest: `digest-${title}`,
      sourceRef,
    }) as Promise<{ id: string }>;

  test("an installation cannot verify its own note, even with a spoofed sourceRef", async () => {
    const note = await remember("inst-a", "own note", "agent:inst-b");
    const own = await use("inst-a", note.id);
    expect(own.promoted).toBe(false);
    expect(own.status).toBe("provisional");

    const other = await use("inst-b", note.id);
    expect(other.promoted).toBe(true);
    expect(other.status).toBe("verified");
  });

  test("a different installation's decisive use verifies a note it did not author", async () => {
    const note = await remember("inst-a", "foreign note");
    const result = await use("inst-b", note.id);
    expect(result.status).toBe("verified");
  });

  test("a revision by another installation makes the reviser the author", async () => {
    const note = await remember("inst-a", "revised note");
    await as("inst-b").knowledge.revise({
      knowledgeId: note.id,
      kind: "fact",
      title: "revised note",
      content: { body: "rewritten by b" },
      sourceDigest: "digest-revised",
    });
    const own = await use("inst-b", note.id);
    expect(own.status).toBe("provisional");
    const other = await use("inst-a", note.id);
    expect(other.status).toBe("verified");
  });

  test("a note with unknown author is never independently sourced", async () => {
    const note = await remember("inst-a", "legacy note");
    await pool.query(`UPDATE knowledge SET author_installation_id = NULL WHERE id = $1`, [note.id]);
    const result = await use("inst-a", note.id);
    expect(result.status).toBe("provisional");
  });

  test("search returns neither another workspace's notes nor retracted ones", async () => {
    await drizzle(pool, { schema })
      .insert(schema.workspace)
      .values({ id: "ws_other", slug: "ws_other", name: "Other" });
    const search = (workspace: string) =>
      createCaller({
        auth: null,
        db: drizzle(pool, { schema }),
        session: null,
        apiKey: { id: "inst-a", referenceId: "user-independence" },
        installationId: "inst-a",
        workspaceId: workspace,
      } as never).knowledge.search({ query: "quokka" });
    const note = await remember("inst-a", "quokka note");
    expect((await search(workspaceId)).map((hit) => hit.id)).toEqual([note.id]);
    expect(await search("ws_other")).toEqual([]);
    await as("inst-a").knowledge.retract({ knowledgeId: note.id });
    expect(await search(workspaceId)).toEqual([]);
  });
});
