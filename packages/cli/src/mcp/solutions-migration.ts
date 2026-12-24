import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { excerptDigest } from "@clankeroverflow/memory-core";

import { openLocalDb, type LocalDb } from "./local-db";

/**
 * Additive migration of local solutions into the knowledge tables as `fix`
 * entries (plan §3.2, Phase 3). Old solution IDs stay resolvable: each
 * migrated row carries origin_id `solution:<id>` and, when it existed, the
 * solution's remote id, so lookups by either alias find the knowledge row.
 *
 * Repeatable and interruptible: each solution is copied in its own
 * transaction and skipped when its alias already exists. A SQLite backup is
 * written once before the first migration of a database.
 */

export type SolutionsMigrationResult = {
  migrated: number;
  skipped: number;
  backupPath: string | null;
};

const BACKUP_SUFFIX = ".pre-fix-migration.bak";

function solutionDigest(row: Record<string, unknown>): string {
  const source = String(row.verification ?? "");
  if (source.trim()) return excerptDigest(source);
  return `sha256:${createHash("sha256")
    .update(String(row.solution ?? ""))
    .digest("hex")}`;
}

/** Back up the database through the SQLite backup API before migrating. */
async function backupDatabase(db: LocalDb, dbPath: string): Promise<string> {
  const backupPath = `${dbPath}${BACKUP_SUFFIX}`;
  if (existsSync(backupPath)) return backupPath;
  mkdirSync(dirname(backupPath), { recursive: true });
  await db.backup(backupPath);
  return backupPath;
}

export async function migrateSolutionsToKnowledge(
  dbPath: string,
  options: { workspaceId?: string } = {},
): Promise<SolutionsMigrationResult> {
  const workspaceId = options.workspaceId ?? "local";
  const db = openLocalDb(dbPath);
  try {
    const pending = db
      .prepare(
        `SELECT s.* FROM solution s
          WHERE NOT EXISTS (
            SELECT 1 FROM knowledge k
             WHERE k.workspace_id = ? AND k.origin_id = 'solution:' || s.id
          )`,
      )
      .all(workspaceId) as Array<Record<string, unknown>>;

    if (!pending.length) {
      return { migrated: 0, skipped: 0, backupPath: null };
    }

    const backupPath = await backupDatabase(db, dbPath);
    let migrated = 0;
    for (const row of pending) {
      const write = db.transaction(() => {
        const id = String(row.id);
        // Legacy entries stay `legacy` unless the solution carried episode
        // evidence (plan: "legacy entries stay legacy unless evidence exists").
        const evidenceIds = JSON.parse(String(row.episode_evidence_ids ?? "[]")) as string[];
        const status = evidenceIds.length > 0 ? "provisional" : "legacy";
        const now = new Date().toISOString();
        const knowledgeId = randomUUID();
        const revisionId = crypto.randomUUID();
        const content = JSON.stringify({
          fix: row.solution,
          verification: row.verification ?? "",
          fingerprints: JSON.parse(String(row.fingerprints ?? "[]")),
          tags: JSON.parse(String(row.tags ?? "[]")),
          framework: row.framework ?? "",
          runtime: row.runtime ?? "",
          packageManager: row.package_manager ?? "",
          packageContext: row.package_context ?? "",
          dependencyContext: row.dependency_context ?? "",
        });
        const provenance = JSON.stringify({
          migratedFrom: "solution",
          migratedAt: now,
          episodeEvidenceIds: evidenceIds,
        });

        db.prepare(
          `INSERT INTO knowledge
             (id, origin_id, remote_id, workspace_id, scope, repository_id, kind, status,
              title, summary, current_revision, source_digest, source_ref, source_validity,
              deleted_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'fix', ?, ?, ?, 1, ?, ?, 'unknown', NULL, ?, ?)`,
        ).run(
          knowledgeId,
          `solution:${id}`,
          row.remote_id ?? null,
          workspaceId,
          row.scope ?? "workspace",
          row.repository_id ? String(row.repository_id) : null,
          status,
          String(row.problem ?? "").slice(0, 500),
          String(row.root_cause ?? "").slice(0, 20_000) || null,
          solutionDigest(row),
          `solution:${id}`,
          String(row.created_at ?? now),
          String(row.updated_at ?? now),
        );
        db.prepare(
          `INSERT INTO knowledge_revision
             (id, knowledge_id, workspace_id, revision, scope, repository_id, kind, status,
              title, summary, content, provenance, source_digest, source_ref, source_validity, created_at)
           VALUES (?, ?, ?, 1, ?, ?, 'fix', ?, ?, ?, ?, ?, ?, ?, 'unknown', ?)`,
        ).run(
          revisionId,
          knowledgeId,
          workspaceId,
          row.scope ?? "workspace",
          row.repository_id ? String(row.repository_id) : null,
          status,
          String(row.problem ?? "").slice(0, 500),
          String(row.root_cause ?? "").slice(0, 20_000) || null,
          content,
          provenance,
          solutionDigest(row),
          `solution:${id}`,
          String(row.created_at ?? now),
        );
        const ftsRow = db.prepare("SELECT rowid FROM knowledge WHERE id = ?").get(knowledgeId) as {
          rowid: number;
        };
        db.prepare("DELETE FROM knowledge_fts WHERE rowid = ?").run(ftsRow.rowid);
        db.prepare(
          "INSERT INTO knowledge_fts(rowid, title, summary, content, tags) VALUES (?, ?, ?, ?, ?)",
        ).run(
          ftsRow.rowid,
          String(row.problem ?? "").slice(0, 500),
          String(row.root_cause ?? "").slice(0, 20_000),
          content,
          "fix",
        );
      });
      write.immediate();
      migrated += 1;
    }
    return { migrated, skipped: 0, backupPath };
  } finally {
    db.close();
  }
}

/** How many solutions still await migration; `clanker doctor` reports this. */
export function pendingSolutionsMigrationCount(
  dbPath: string,
  options: { workspaceId?: string } = {},
): number {
  const workspaceId = options.workspaceId ?? "local";
  const db = openLocalDb(dbPath);
  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS n FROM solution s
          WHERE NOT EXISTS (
            SELECT 1 FROM knowledge k
             WHERE k.workspace_id = ? AND k.origin_id = 'solution:' || s.id
          )`,
      )
      .get(workspaceId) as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}
