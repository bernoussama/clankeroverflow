import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { fileURLToPath, URL as NodeURL } from "node:url";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import * as schema from "./schema";

// The knowledge sync feed serves rows with seq > the client's cursor. These
// tests run real concurrent transactions against Postgres to check that no
// committed write can land behind a cursor a client already holds.
describe("knowledge sync feed positions", () => {
  let adminPool: Pool;
  let pool: Pool;
  let testDatabaseName: string;

  beforeAll(async () => {
    const connectionString =
      process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/clankeroverflow";
    const baseUrl = new NodeURL(connectionString);
    const adminUrl = new NodeURL(baseUrl);
    adminUrl.pathname = "/postgres";
    testDatabaseName = `clankeroverflow_seq_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    adminPool = new Pool({ connectionString: adminUrl.toString() });
    await adminPool.query(`CREATE DATABASE "${testDatabaseName}"`);
    const testUrl = new NodeURL(baseUrl);
    testUrl.pathname = `/${testDatabaseName}`;
    pool = new Pool({ connectionString: testUrl.toString() });
    const migrationsFolder = fileURLToPath(new NodeURL("./migrations", import.meta.url));
    await migrate(drizzle(pool, { schema }), { migrationsFolder });
  });

  afterAll(async () => {
    await pool.end();
    await adminPool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [testDatabaseName],
    );
    await adminPool.query(`DROP DATABASE "${testDatabaseName}"`);
    await adminPool.end();
  });

  const insert = (client: PoolClient | Pool, id: string) =>
    client.query(
      `INSERT INTO knowledge (id, kind, title, source_digest) VALUES ($1, 'fix', $1, 'digest')`,
      [id],
    );

  /** One sync page as the router reads it: everything after the cursor, by seq. */
  const feed = async (cursor: number) =>
    (
      await pool.query<{ id: string; seq: string }>(
        `SELECT id, seq FROM knowledge WHERE seq > $1 ORDER BY seq`,
        [cursor],
      )
    ).rows.map((row) => ({ id: row.id, seq: Number(row.seq) }));

  const maxSeq = async () =>
    Number(
      (await pool.query<{ seq: string | null }>(`SELECT max(seq) AS seq FROM knowledge`)).rows[0]!
        .seq ?? 0,
    );

  test("a write that commits after a later-started write is not skipped", async () => {
    const start = await maxSeq();
    const a = await pool.connect();
    const b = await pool.connect();
    try {
      // A writes first but commits last; B writes and commits in between.
      await a.query("BEGIN");
      await insert(a, "slow-writer");
      await b.query("BEGIN");
      await insert(b, "fast-writer");
      await b.query("COMMIT");

      // A client syncs while A is still open and keeps the cursor it is given.
      const firstPage = await feed(start);
      expect(firstPage.map((row) => row.id)).toEqual(["fast-writer"]);
      const cursor = firstPage.at(-1)!.seq;

      await a.query("COMMIT");
      expect((await feed(cursor)).map((row) => row.id)).toEqual(["slow-writer"]);
    } finally {
      a.release();
      b.release();
    }
  });

  test("an update moves an already-synced row past the client's cursor", async () => {
    await insert(pool, "revised-later");
    const cursor = await maxSeq();
    await pool.query(`UPDATE knowledge SET title = 'revised' WHERE id = 'revised-later'`);
    expect((await feed(cursor)).map((row) => row.id)).toEqual(["revised-later"]);
  });
});
