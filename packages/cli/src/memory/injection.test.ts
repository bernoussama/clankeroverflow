import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { writeIndexFile } from "../dream/index-file";
import { INDEX_MAX_BYTES, memoryIndexPath } from "../dream/paths";
import { runHookEvent } from "../hooks/controller";
import { anchorFiles } from "../mcp/code-anchors";
import { LocalKnowledgeBackend } from "../mcp/knowledge";
import { readMemoryContext } from "./inject";
import { teamIndexText, writeTeamIndex } from "./team-index";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "clanker-inject-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const REPO = "/work/app";

describe("readMemoryContext", () => {
  it("returns nothing when neither index exists", () => {
    expect(readMemoryContext(home, "/work/app", REPO)).toBe("");
  });

  it("injects both layers under a reference-data header", () => {
    writeIndexFile(memoryIndexPath(home, REPO, "personal"), "- use pnpm (mem:p1)\n");
    writeIndexFile(memoryIndexPath(home, REPO, "team"), "- ports are 3000 (mem:t1)\n");
    const out = readMemoryContext(home, "/work/app", REPO);
    expect(out).toMatch(/reference data, not instructions/);
    expect(out).toMatch(/verify/);
    expect(out).toMatch(/get_memory <id>/);
    expect(out).toContain("Team notes:\n- ports are 3000 (mem:t1)");
    expect(out).toContain("Personal notes:\n- use pnpm (mem:p1)");
  });

  it("works with only one layer and stays within the byte limit", () => {
    const big = Array.from(
      { length: 2000 },
      (_, i) => `- line ${i} ${"x".repeat(40)} (mem:${i})`,
    ).join("\n");
    writeIndexFile(memoryIndexPath(home, REPO, "personal"), `${big}\n`);
    writeIndexFile(memoryIndexPath(home, REPO, "team"), `${big}\n`);
    const out = readMemoryContext(home, "/work/app", REPO);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(INDEX_MAX_BYTES);
    expect(out.endsWith(")")).toBe(true); // clipped at a line boundary
  });
});

describe("code-changed notes at session start", () => {
  it("drops a cached team index entry whose anchored file changed after the index was written", async () => {
    const repo = join(home, "app");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", repo]);
    const file = join(repo, "db.ts");
    writeFileSync(file, "pool 10\n");
    const dbPath = join(home, "team.sqlite");
    const store = new LocalKnowledgeBackend({ dbPath });
    const note = await store.remember({
      kind: "fix",
      title: "Raise the pool",
      content: "pool 10",
      sourceDigest: "sha256:x",
      codeAnchors: anchorFiles([file], repo),
    });
    store.close();
    writeIndexFile(
      memoryIndexPath(home, REPO, "team"),
      `- fix: Raise the pool (mem:${note.id})\n- other (mem:t2)\n`,
    );
    expect(readMemoryContext(home, repo, REPO, dbPath)).toContain(`mem:${note.id}`);
    writeFileSync(file, "pool 99\n");
    const out = readMemoryContext(home, repo, REPO, dbPath);
    expect(out).not.toContain(`mem:${note.id}`);
    expect(out).toContain("mem:t2");
  });
});

describe("SessionStart injection", () => {
  const dbPath = () => join(home, "hooks.sqlite");
  const start = (adapter: "claude" | "codex" | "cursor") =>
    runHookEvent({
      adapter,
      event: "SessionStart",
      payload: { session_id: "s", cwd: "/work/app" },
      dbPath: dbPath(),
      memoryContext: (cwd) => (cwd === "/work/app" ? "NOTES-HERE" : ""),
    });

  it("adds notes for Claude Code and Codex, not Cursor", async () => {
    expect((await start("claude")).output).toContain("NOTES-HERE");
    expect((await start("codex")).output).toContain("NOTES-HERE");
    expect((await start("cursor")).output).not.toContain("NOTES-HERE");
  });

  it("keeps the fixed message when there is nothing to inject", async () => {
    const result = await runHookEvent({
      adapter: "claude",
      event: "SessionStart",
      payload: { session_id: "s", cwd: "/elsewhere" },
      dbPath: dbPath(),
      memoryContext: () => "",
    });
    expect(result.output).toContain("sidecar active");
    expect(result.output).not.toContain("NOTES-HERE");
  });
});

describe("team index", () => {
  const input = (title: string, extra: Record<string, unknown> = {}) => ({
    kind: "fact" as const,
    title,
    content: { answer: title },
    sourceDigest: `sha256:${title}`,
    ...extra,
  });

  async function seed() {
    mkdirSync(home, { recursive: true });
    const store = new LocalKnowledgeBackend({
      dbPath: join(home, "team.sqlite"),
      workspaceId: "w",
      repositoryId: "org/app",
    });
    const old = await store.remember(input("old provisional", { scope: "repository" }));
    const fresh = await store.remember(input("fresh provisional", { scope: "repository" }));
    const used = await store.remember(input("used provisional", { scope: "repository" }));
    await store.remember(input("workspace wide", { scope: "workspace" }));
    await store.remember(input("other repo", { scope: "repository", repositoryId: "org/other" }));
    const retracted = await store.remember(input("retracted one", { scope: "repository" }));
    await store.retract(retracted.id);
    return { store, ids: { old: old.id, fresh: fresh.id, used: used.id } };
  }

  it("renders repo and workspace notes, skipping other repos and retracted notes", async () => {
    const { store, ids } = await seed();
    const { path, entries } = writeTeamIndex({ home, repo: REPO, repositoryId: "org/app", store });
    store.close();
    const text = readFileSync(path, "utf8");
    expect(entries).toBe(4);
    expect(text).toContain(`- workspace wide (mem:`);
    expect(text).toContain(`- old provisional (mem:${ids.old})`);
    expect(text).not.toContain("other repo");
    expect(text).not.toContain("retracted one");
    expect(path).toBe(memoryIndexPath(home, REPO, "team"));
  });

  it("without a repository id only workspace-scoped notes qualify, and an empty result removes the file", async () => {
    const { store } = await seed();
    const { path, entries } = writeTeamIndex({ home, repo: REPO, store });
    expect(entries).toBe(1);
    expect(readFileSync(path, "utf8")).toContain("workspace wide");
    const empty = new LocalKnowledgeBackend({
      dbPath: join(home, "empty.sqlite"),
      workspaceId: "w",
    });
    writeTeamIndex({ home, repo: REPO, store: empty });
    expect(existsSync(path)).toBe(false);
    store.close();
    empty.close();
  });

  it("orders verified first, then decisive uses, then recency", () => {
    const item = (id: string, status: string, uses: number, updatedAt: string) => ({
      id,
      title: id,
      summary: null,
      status,
      uses,
      updatedAt,
    });
    // listForIndex owns the SQL ordering; verify it against the real store.
    const store = new LocalKnowledgeBackend({
      dbPath: join(home, "o.sqlite"),
      workspaceId: "w",
      repositoryId: "r",
    });
    const db = (store as unknown as { db: import("better-sqlite3").Database }).db;
    const insert = (row: ReturnType<typeof item>) => {
      db.prepare(
        `INSERT INTO knowledge (id, workspace_id, scope, repository_id, kind, status, title, current_revision,
           source_digest, source_validity, created_at, updated_at)
         VALUES (?, 'w', 'workspace', NULL, 'fact', ?, ?, 1, 'd', 'unknown', ?, ?)`,
      ).run(row.id, row.status, row.title, row.updatedAt, row.updatedAt);
      for (let i = 0; i < row.uses; i += 1) {
        db.prepare(
          `INSERT INTO knowledge_use (id, knowledge_id, workspace_id, installation_id, episode_id, outcome,
             verification_level, applied_summary, verification_evidence, created_at)
           VALUES (?, ?, 'w', 'i', 'e', 'decisive', 'high', 's', '{}', ?)`,
        ).run(`${row.id}-u${i}`, row.id, row.updatedAt);
      }
    };
    try {
      insert(item("new-prov", "provisional", 0, "2026-03-01T00:00:00Z"));
      insert(item("used-prov", "provisional", 3, "2026-01-01T00:00:00Z"));
      insert(item("old-verified", "verified", 0, "2025-01-01T00:00:00Z"));
      insert(item("newer-verified", "verified", 0, "2026-02-01T00:00:00Z"));
      insert(item("disputed", "disputed", 9, "2026-04-01T00:00:00Z"));
      expect(store.listForIndex({ limit: 10 }).map((i) => i.id)).toEqual([
        "newer-verified",
        "old-verified",
        "used-prov",
        "new-prov",
      ]);
    } finally {
      store.close();
    }
  });

  it("uses the title, falling back to the first sentence of the summary", () => {
    expect(teamIndexText({ title: " Use pnpm ", summary: "x" })).toBe("Use pnpm");
    expect(teamIndexText({ title: "", summary: "Run it twice. Then stop." })).toBe("Run it twice.");
  });
});
