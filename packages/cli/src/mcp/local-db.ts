import { chmodSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";

import Database from "better-sqlite3";

export type LocalDb = Database.Database;

function hasColumn(db: LocalDb, table: string, column: string) {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(
    (entry) => entry.name === column,
  );
}

function addColumn(db: LocalDb, table: string, column: string, definition: string) {
  if (!hasColumn(db, table, column))
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function initializeKeywordSchema(db: LocalDb) {
  db.pragma("foreign_keys = ON");
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS local_migration (
      id INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS solution (
      id TEXT PRIMARY KEY,
      problem TEXT NOT NULL,
      solution TEXT NOT NULL,
      tags TEXT,
      score INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      root_cause TEXT NOT NULL DEFAULT '',
      verification TEXT NOT NULL DEFAULT '',
      fingerprints TEXT NOT NULL DEFAULT '[]',
      framework TEXT NOT NULL DEFAULT '',
      runtime TEXT NOT NULL DEFAULT '',
      package_manager TEXT NOT NULL DEFAULT '',
      package_context TEXT NOT NULL DEFAULT '',
      dependency_context TEXT NOT NULL DEFAULT '',
      scope TEXT NOT NULL DEFAULT 'workspace' CHECK (scope IN ('repository', 'workspace')),
      repository_id TEXT NOT NULL DEFAULT '',
      confidence TEXT NOT NULL DEFAULT 'medium' CHECK (confidence IN ('high', 'medium')),
      status TEXT NOT NULL DEFAULT 'legacy' CHECK (status IN ('provisional', 'verified', 'needs_revalidation', 'disputed', 'superseded', 'reverted', 'legacy', 'legacy_unverified')),
      visibility TEXT NOT NULL DEFAULT 'local_only' CHECK (visibility IN ('local_only', 'workspace')),
      revision INTEGER NOT NULL DEFAULT 1,
      episode_evidence_ids TEXT NOT NULL DEFAULT '[]'
    );

    CREATE TABLE IF NOT EXISTS solution_vote (
      solution_id TEXT PRIMARY KEY NOT NULL,
      vote TEXT NOT NULL CHECK (vote IN ('up', 'down')),
      created_at TEXT NOT NULL,
      FOREIGN KEY (solution_id) REFERENCES solution(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS solution_revision (
      id TEXT PRIMARY KEY,
      solution_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      status TEXT NOT NULL,
      payload TEXT NOT NULL,
      evidence TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      FOREIGN KEY (solution_id) REFERENCES solution(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS pending_queue (
      id TEXT PRIMARY KEY,
      operation TEXT NOT NULL CHECK (operation IN ('learn', 'dismiss', 'record_use', 'report_conflict')),
      solution_id TEXT,
      payload TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'in_flight', 'synced', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS solution_dismissal (
      id TEXT PRIMARY KEY,
      solution_id TEXT NOT NULL,
      episode_id TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      FOREIGN KEY (solution_id) REFERENCES solution(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS solution_use (
      id TEXT PRIMARY KEY,
      solution_id TEXT NOT NULL,
      episode_id TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('decisive', 'partial', 'ineffective')),
      applied_summary TEXT NOT NULL,
      verification_evidence TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (solution_id) REFERENCES solution(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS solution_conflict (
      id TEXT PRIMARY KEY,
      solution_id TEXT NOT NULL,
      episode_id TEXT,
      conflict_summary TEXT NOT NULL,
      evidence TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (solution_id) REFERENCES solution(id) ON DELETE CASCADE
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS solution_fts USING fts5(
      problem,
      solution,
      tags,
      content='solution',
      content_rowid='rowid'
    );
  `);

  // Existing v2 databases have the flat solution shape. Additive migrations
  // preserve those rows as explicit legacy entries outside default search.
  addColumn(db, "solution", "root_cause", "TEXT NOT NULL DEFAULT ''");
  addColumn(db, "solution", "verification", "TEXT NOT NULL DEFAULT ''");
  addColumn(db, "solution", "fingerprints", "TEXT NOT NULL DEFAULT '[]'");
  addColumn(db, "solution", "framework", "TEXT NOT NULL DEFAULT ''");
  addColumn(db, "solution", "runtime", "TEXT NOT NULL DEFAULT ''");
  addColumn(db, "solution", "package_manager", "TEXT NOT NULL DEFAULT ''");
  addColumn(db, "solution", "package_context", "TEXT NOT NULL DEFAULT ''");
  addColumn(db, "solution", "dependency_context", "TEXT NOT NULL DEFAULT ''");
  addColumn(db, "solution", "scope", "TEXT NOT NULL DEFAULT 'workspace'");
  addColumn(db, "solution", "repository_id", "TEXT NOT NULL DEFAULT ''");
  addColumn(db, "solution", "confidence", "TEXT NOT NULL DEFAULT 'medium'");
  addColumn(db, "solution", "status", "TEXT NOT NULL DEFAULT 'legacy'");
  addColumn(db, "solution", "visibility", "TEXT NOT NULL DEFAULT 'local_only'");
  addColumn(db, "solution", "revision", "INTEGER NOT NULL DEFAULT 1");
  addColumn(db, "solution", "episode_evidence_ids", "TEXT NOT NULL DEFAULT '[]'");

  // Repair malformed values from hand-edited/early development databases.
  db.exec(`
    UPDATE solution SET scope = 'workspace' WHERE scope NOT IN ('repository', 'workspace') OR scope IS NULL;
    UPDATE solution SET confidence = 'medium' WHERE confidence NOT IN ('high', 'medium') OR confidence IS NULL;
    UPDATE solution SET status = 'legacy' WHERE status NOT IN ('provisional', 'verified', 'needs_revalidation', 'disputed', 'superseded', 'reverted', 'legacy', 'legacy_unverified') OR status IS NULL;
    UPDATE solution SET visibility = 'local_only' WHERE visibility NOT IN ('local_only', 'workspace') OR visibility IS NULL;
    UPDATE solution SET revision = 1 WHERE revision IS NULL OR revision < 1;
    UPDATE solution SET fingerprints = '[]' WHERE fingerprints IS NULL;
    UPDATE solution SET episode_evidence_ids = '[]' WHERE episode_evidence_ids IS NULL;
  `);
}

function hasLegacySemanticSchema(db: LocalDb) {
  const names = db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE name IN ('solution_vec', 'solution_embedding', 'local_config')`,
    )
    .all() as Array<{ name: string }>;
  return names.length > 0;
}

function validateMigratedDb(db: LocalDb, expectedSolutions: number, expectedVotes: number) {
  const solutionCount = (
    db.prepare("SELECT COUNT(*) AS count FROM solution").get() as { count: number }
  ).count;
  const voteCount = (
    db.prepare("SELECT COUNT(*) AS count FROM solution_vote").get() as { count: number }
  ).count;
  const ftsCount = (
    db.prepare("SELECT COUNT(*) AS count FROM solution_fts").get() as { count: number }
  ).count;
  const integrity = db.pragma("integrity_check", { simple: true });
  const foreignKeyErrors = db.pragma("foreign_key_check") as unknown[];
  if (
    solutionCount !== expectedSolutions ||
    voteCount !== expectedVotes ||
    ftsCount !== expectedSolutions ||
    integrity !== "ok" ||
    foreignKeyErrors.length > 0
  ) {
    throw new Error(
      `Keyword-only database migration validation failed (solutions ${solutionCount}/${expectedSolutions}, votes ${voteCount}/${expectedVotes}, FTS ${ftsCount}/${expectedSolutions}, integrity ${String(integrity)}, foreign keys ${foreignKeyErrors.length})`,
    );
  }
}

function withMigrationLock<T>(dbPath: string, migrate: () => T): T {
  const lockPath = `${dbPath}.keyword-v2-migration-lock.sqlite`;
  const lock = new Database(lockPath, { timeout: 120_000 });
  let completed = false;
  try {
    lock.pragma("journal_mode = DELETE");
    lock.exec(`
      CREATE TABLE IF NOT EXISTS migration_lock (
        id INTEGER PRIMARY KEY CHECK (id = 1)
      );
      BEGIN EXCLUSIVE;
    `);
    const result = migrate();
    completed = true;
    return result;
  } finally {
    if (lock.inTransaction) lock.exec(completed ? "COMMIT" : "ROLLBACK");
    lock.close();
  }
}

/**
 * sqlite-vec virtual tables cannot be dropped after the extension is removed:
 * SQLite reports `no such module: vec0`. Rebuild only the durable keyword data
 * into a fresh database and atomically swap it into place instead.
 */
function migrateLegacySemanticDbLocked(dbPath: string) {
  const temporaryPath = `${dbPath}.keyword-v2.tmp`;
  const backupPath = `${dbPath}.semantic-v1.backup`;

  if (!existsSync(dbPath) && existsSync(backupPath)) renameSync(backupPath, dbPath);
  if (!existsSync(dbPath)) return false;
  rmSync(temporaryPath, { force: true });
  rmSync(`${temporaryPath}-wal`, { force: true });
  rmSync(`${temporaryPath}-shm`, { force: true });

  const legacy = new Database(dbPath);
  if (!hasLegacySemanticSchema(legacy)) {
    const integrity = legacy.pragma("integrity_check", { simple: true });
    legacy.close();
    if (integrity === "ok") rmSync(backupPath, { force: true });
    return false;
  }
  legacy.pragma("wal_checkpoint(TRUNCATE)");
  const expectedSolutions = (
    legacy.prepare("SELECT COUNT(*) AS count FROM solution").get() as { count: number }
  ).count;
  const expectedVotes = (
    legacy.prepare("SELECT COUNT(*) AS count FROM solution_vote").get() as { count: number }
  ).count;
  legacy.close();

  const migrated = new Database(temporaryPath);
  try {
    initializeKeywordSchema(migrated);
    migrated.pragma("foreign_keys = OFF");
    migrated.prepare("ATTACH DATABASE ? AS legacy").run(dbPath);
    const copy = migrated.transaction(() => {
      migrated.exec(`
        INSERT INTO solution(rowid, id, problem, solution, tags, score, created_at, updated_at)
        SELECT rowid, id, problem, solution, tags, score, created_at, updated_at
        FROM legacy.solution;

        INSERT INTO solution_vote(solution_id, vote, created_at)
        SELECT solution_id, vote, created_at FROM legacy.solution_vote;

        INSERT OR IGNORE INTO local_migration(id, applied_at)
        SELECT id, applied_at FROM legacy.local_migration;

        INSERT OR REPLACE INTO local_migration(id, applied_at)
        VALUES (2, datetime('now'));

        INSERT INTO solution_fts(solution_fts) VALUES ('rebuild');
      `);
    });
    copy.immediate();
    migrated.exec("DETACH DATABASE legacy");
    migrated.pragma("foreign_keys = ON");
    validateMigratedDb(migrated, expectedSolutions, expectedVotes);
  } catch (error) {
    migrated.close();
    rmSync(temporaryPath, { force: true });
    rmSync(`${temporaryPath}-wal`, { force: true });
    rmSync(`${temporaryPath}-shm`, { force: true });
    throw error;
  }
  migrated.close();

  rmSync(backupPath, { force: true });
  renameSync(dbPath, backupPath);
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
  try {
    renameSync(temporaryPath, dbPath);
    rmSync(`${temporaryPath}-wal`, { force: true });
    rmSync(`${temporaryPath}-shm`, { force: true });
    const verification = new Database(dbPath);
    initializeKeywordSchema(verification);
    validateMigratedDb(verification, expectedSolutions, expectedVotes);
    verification.close();
    rmSync(backupPath, { force: true });
  } catch (error) {
    rmSync(dbPath, { force: true });
    if (existsSync(backupPath)) renameSync(backupPath, dbPath);
    throw error;
  }
  return true;
}

export function migrateLegacySemanticDb(dbPath: string) {
  if (dbPath === ":memory:") return false;
  const backupPath = `${dbPath}.semantic-v1.backup`;
  if (!existsSync(dbPath) && !existsSync(backupPath)) return false;

  // A separate SQLite database provides a crash-safe, cross-process lock. The
  // lock survives process failure as a small sidecar file, while SQLite itself
  // releases the exclusive transaction automatically when the owner exits.
  return withMigrationLock(dbPath, () => migrateLegacySemanticDbLocked(dbPath));
}

export function openLocalDb(dbPath: string): LocalDb {
  mkdirSync(dirname(dbPath), { recursive: true });
  migrateLegacySemanticDb(dbPath);

  const db = new Database(dbPath);
  initializeKeywordSchema(db);
  // The local DB may contain queued credentials or workspace context. Keep the
  // database and sidecar WAL files private to the current user.
  chmodSync(dbPath, 0o600);
  for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
    if (existsSync(sidecar)) chmodSync(sidecar, 0o600);
  }

  return db;
}
