import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

import { Pool } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";

import journal from "./migrations/meta/_journal.json";

const url = new URL(
  process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/clankeroverflow",
);
const name = `workspace_members_${randomBytes(4).toString("hex")}`;
let admin: Pool;
let pool: Pool;

async function migrate(tags: string[]) {
  for (const tag of tags)
    await pool.query(readFileSync(new URL(`./migrations/${tag}.sql`, import.meta.url), "utf8"));
}

beforeAll(async () => {
  admin = new Pool({
    connectionString: Object.assign(new URL(url), { pathname: "/postgres" }).href,
  });
  await admin.query(`CREATE DATABASE "${name}"`);
  pool = new Pool({ connectionString: Object.assign(new URL(url), { pathname: `/${name}` }).href });
});
afterAll(async () => {
  await pool.end();
  await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await admin.end();
});

test("0016 keeps the access everyone had and gives each workspace one owner", async () => {
  const tags = journal.entries.map((entry) => entry.tag);
  const at = tags.indexOf("0016_workspace_members");
  await migrate(tags.slice(0, at));
  await pool.query(`
    INSERT INTO workspace (id, slug, name, created_at) VALUES ('side', 'side', 'Side', now() + interval '1 day');
    INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES
      ('newer', 'n', 'n@example.invalid', false, now(), now()),
      ('older', 'o', 'o@example.invalid', false, now() - interval '1 year', now());
    INSERT INTO api_key (id, workspace_id, user_id, key_preview, key, name, created_at, updated_at)
      VALUES ('k', 'side', 'newer', 'clk_', 'hash', 'k', now(), now());
  `);
  await migrate(tags.slice(at));
  const { rows } = await pool.query(
    "SELECT workspace_id, user_id, role FROM workspace_member ORDER BY 1, 2",
  );
  expect(rows).toEqual([
    { workspace_id: "default", user_id: "newer", role: "member" },
    { workspace_id: "default", user_id: "older", role: "owner" },
    { workspace_id: "side", user_id: "newer", role: "owner" },
  ]);
});
