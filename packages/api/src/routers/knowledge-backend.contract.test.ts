import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { URL as NodeURL } from "node:url";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { schema } from "@clankeroverflow/db";
import { runKnowledgeBackendContract } from "@clankeroverflow/memory-core";

import { t } from "../index";
import { appRouter } from "./index";

/**
 * Knowledge backend contract (Postgres): the hosted router must satisfy the
 * same behavioral agreement as the SQLite backend. Requires the docker
 * Postgres (postgres/postgres@localhost:5432); skips otherwise.
 */

const createCaller = t.createCallerFactory(appRouter);

const baseUrl =
  process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/clankeroverflow";

async function databaseReachable() {
  const pool = new Pool({ connectionString: baseUrl, max: 1, connectionTimeoutMillis: 5_000 });
  try {
    await pool.query("SELECT 1");
    return true;
  } catch (error) {
    console.warn(`[contract-postgres] database unreachable, skipping: ${String(error)}`);
    return false;
  } finally {
    await pool.end();
  }
}

const reachable = await databaseReachable();

describe.skipIf(!reachable)("knowledge backend contract (Postgres)", () => {
  let adminPool: Pool;
  let pool: Pool;
  let testDatabaseName: string;
  let workspaceId: string;

  beforeAll(async () => {
    const adminUrl = new NodeURL(baseUrl);
    adminUrl.pathname = "/postgres";
    adminPool = new Pool({ connectionString: adminUrl.toString() });
    testDatabaseName = `knowledge_contract_${Date.now()}_${randomBytes(3).toString("hex")}`;
    await adminPool.query(`CREATE DATABASE "${testDatabaseName}"`);
    const testUrl = new NodeURL(baseUrl);
    testUrl.pathname = `/${testDatabaseName}`;
    pool = new Pool({ connectionString: testUrl.toString() });
    const db = drizzle(pool, { schema });
    await migrate(db, {
      migrationsFolder: fileURLToPath(new NodeURL("../../../db/src/migrations", import.meta.url)),
    });
    // A deployment seeds one workspace; the contract provisions its own,
    // plus the user the installation credential belongs to.
    workspaceId = `ws_${createHash("sha256").update(testDatabaseName).digest("hex").slice(0, 12)}`;
    await db
      .insert(schema.workspace)
      .values({ id: workspaceId, slug: testDatabaseName, name: testDatabaseName });
    await db.insert(schema.user).values({
      id: "user-contract",
      name: "Contract Runner",
      email: `contract-${testDatabaseName}@example.invalid`,
      emailVerified: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  });

  afterAll(async () => {
    await pool?.end();
    if (adminPool) {
      await adminPool.query(`DROP DATABASE IF EXISTS "${testDatabaseName}"`);
      await adminPool.end();
    }
  });

  test("the hosted router satisfies the shared knowledge contract", async () => {
    const db = drizzle(pool, { schema });
    const caller = createCaller({
      auth: null,
      db,
      session: null,
      apiKey: { id: "installation-a", referenceId: "user-contract" },
      installationId: "installation-a",
      workspaceId,
    } as never);

    await runKnowledgeBackendContract({
      remember: async (input) => {
        const result = (await caller.knowledge.remember({
          kind: input.kind,
          title: input.title,
          content: input.content,
          sourceDigest: input.sourceDigest,
          originId: input.originId,
          operationId: input.operationId,
          scope: input.scope,
          repositoryId: input.repositoryId,
          incompatible: input.incompatible,
        })) as { id: string; revision: number };
        return { id: result.id, revision: result.revision };
      },
      revise: async (input) => {
        const { reviseId, ...rest } = input;
        const result = (await caller.knowledge.revise({
          knowledgeId: reviseId,
          kind: rest.kind,
          title: rest.title,
          content: rest.content,
          sourceDigest: rest.sourceDigest,
          expectedRevision: rest.expectedRevision,
          operationId: rest.operationId,
        })) as { id: string; revision: number };
        return { id: result.id, revision: result.revision };
      },
      retract: async (id) => {
        await caller.knowledge.retract({ knowledgeId: id });
      },
      remove: async (id) => {
        await caller.knowledge.delete({ knowledgeId: id });
      },
      search: async (query, options) => {
        const results = await caller.knowledge.search({
          query,
          limit: 10,
          repositoryId: options?.repositoryId,
        });
        return results.map((row) => ({ id: row.id }));
      },
      getStatus: async (id) => {
        try {
          const detail = (await caller.knowledge.get({ id, includeHistory: false })) as {
            item: { status: string };
          };
          return detail.item.status;
        } catch {
          return null;
        }
      },
      getRecommendation: async (id) => {
        try {
          const detail = (await caller.knowledge.get({ id, includeHistory: false })) as {
            item: { reuseRecommendation: "reuse" | "candidate" | "abstain" };
          };
          const rendered = detail.item.reuseRecommendation;
          return rendered === "reuse" ? "supported" : rendered;
        } catch {
          return null;
        }
      },
    });
    expect(true).toBe(true);
  });

  test("no revision puts content back on a deleted note, even one racing the delete", async () => {
    const db = drizzle(pool, { schema });
    const caller = createCaller({
      auth: null,
      db,
      session: null,
      apiKey: { id: "installation-a", referenceId: "user-contract" },
      installationId: "installation-a",
      workspaceId,
    } as never);
    const note = { kind: "fact" as const, title: "t", content: "secret", sourceDigest: "sha256:x" };
    const ids: string[] = [];
    for (let round = 0; round < 40; round++) {
      const { id } = (await caller.knowledge.remember(note)) as { id: string };
      ids.push(id);
      const revise = () => caller.knowledge.revise({ ...note, knowledgeId: id, title: "late" });
      await Promise.allSettled([revise(), caller.knowledge.delete({ knowledgeId: id })]);
      await expect(revise()).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    const left = await pool.query(
      `SELECT id FROM knowledge WHERE id = ANY($1) AND (title <> '' OR deleted_at IS NULL)
       UNION ALL SELECT id FROM knowledge_revision WHERE knowledge_id = ANY($1)
       UNION ALL SELECT id FROM knowledge_evidence WHERE knowledge_id = ANY($1)`,
      [ids],
    );
    expect(left.rows).toEqual([]);
  }, 30_000);

  test("nothing brings a retracted note back, even a write racing the retraction", async () => {
    const db = drizzle(pool, { schema });
    const as = (installationId: string) =>
      createCaller({
        auth: null,
        db,
        session: null,
        apiKey: { id: installationId, referenceId: "user-contract" },
        installationId,
        workspaceId,
      } as never);
    const caller = as("installation-a");
    const note = { kind: "fact" as const, title: "t", content: "c", sourceDigest: "sha256:x" };
    const ids: string[] = [];
    for (let round = 0; round < 40; round++) {
      const { id } = (await caller.knowledge.remember(note)) as { id: string };
      ids.push(id);
      const revise = () => caller.knowledge.revise({ ...note, knowledgeId: id, title: "late" });
      const report = () =>
        caller.knowledge.reportConflict({ knowledgeId: id, reason: "wrong", evidence: {} });
      await Promise.allSettled([revise(), report(), caller.knowledge.retract({ knowledgeId: id })]);
      await expect(revise()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect(await report()).toMatchObject({ status: "retracted" });
      for (const installation of ["installation-b", "installation-c"]) {
        const use = await as(installation).knowledge.recordUse({
          knowledgeId: id,
          episodeId: `episode-${installation}`,
          outcome: "ineffective",
          verificationLevel: "high",
          appliedSummary: "did not help",
          verificationEvidence: {},
        });
        expect(use).toMatchObject({ status: "retracted" });
      }
    }
    const left = await pool.query(
      `SELECT id FROM knowledge WHERE id = ANY($1) AND status <> 'retracted'`,
      [ids],
    );
    expect(left.rows).toEqual([]);
  }, 30_000);
});
