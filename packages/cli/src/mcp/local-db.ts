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

  initializeKnowledgeSchema(db);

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

/**
 * Local mirror for the private workspace knowledge envelope. SQLite is the
 * source of truth in local mode; remote mode uses these same tables as a
 * durable mirror/outbox. Content is stored as JSON text so the local adapter
 * does not need a second serialization format beside the hosted JSONB model.
 */
function initializeKnowledgeSchema(db: LocalDb) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS knowledge (
      id TEXT PRIMARY KEY,
      origin_id TEXT,
      remote_id TEXT,
      workspace_id TEXT NOT NULL DEFAULT 'default',
      scope TEXT NOT NULL DEFAULT 'workspace' CHECK (scope IN ('workspace', 'repository')),
      repository_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('fix', 'fact', 'decision', 'runbook', 'entity')),
      status TEXT NOT NULL DEFAULT 'provisional' CHECK (status IN ('provisional', 'verified', 'needs_revalidation', 'disputed', 'superseded', 'reverted', 'legacy')),
      title TEXT NOT NULL,
      summary TEXT,
      current_revision INTEGER NOT NULL DEFAULT 1,
      source_digest TEXT NOT NULL,
      source_ref TEXT,
      source_validity TEXT NOT NULL DEFAULT 'unknown' CHECK (source_validity IN ('unknown', 'valid', 'stale', 'invalid')),
      source_observed_at TEXT,
      source_valid_from TEXT,
      source_valid_until TEXT,
      source_checked_at TEXT,
      deleted_at TEXT,
      incompatible INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (scope = 'workspace' OR repository_id IS NOT NULL),
      CHECK (current_revision > 0)
    );

    DROP INDEX IF EXISTS knowledge_origin_id_unique;
    DROP INDEX IF EXISTS knowledge_remote_id_unique;
    CREATE UNIQUE INDEX IF NOT EXISTS knowledge_workspace_origin_unique
      ON knowledge(workspace_id, origin_id) WHERE origin_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS knowledge_workspace_remote_unique
      ON knowledge(workspace_id, remote_id) WHERE remote_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS knowledge_workspace_scope_idx
      ON knowledge(workspace_id, scope, repository_id);
    CREATE INDEX IF NOT EXISTS knowledge_kind_status_idx
      ON knowledge(workspace_id, kind, status);

    CREATE TABLE IF NOT EXISTS knowledge_revision (
      id TEXT PRIMARY KEY,
      knowledge_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('workspace', 'repository')),
      repository_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('fix', 'fact', 'decision', 'runbook', 'entity')),
      status TEXT NOT NULL CHECK (status IN ('provisional', 'verified', 'needs_revalidation', 'disputed', 'superseded', 'reverted', 'legacy')),
      title TEXT NOT NULL,
      summary TEXT,
      content TEXT NOT NULL,
      provenance TEXT NOT NULL DEFAULT '{}',
      source_digest TEXT NOT NULL,
      source_ref TEXT,
      source_validity TEXT NOT NULL DEFAULT 'unknown' CHECK (source_validity IN ('unknown', 'valid', 'stale', 'invalid')),
      source_observed_at TEXT,
      source_valid_from TEXT,
      source_valid_until TEXT,
      source_checked_at TEXT,
          incompatible INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_at TEXT NOT NULL,
      UNIQUE (knowledge_id, revision),
      FOREIGN KEY (knowledge_id) REFERENCES knowledge(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS knowledge_revision_workspace_idx
      ON knowledge_revision(workspace_id);
    CREATE INDEX IF NOT EXISTS knowledge_revision_knowledge_idx
      ON knowledge_revision(knowledge_id, revision);

    CREATE TABLE IF NOT EXISTS knowledge_evidence (
      id TEXT PRIMARY KEY,
      knowledge_id TEXT NOT NULL,
      revision_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('observation', 'verification', 'source', 'user_report', 'automated_check')),
      source_ref TEXT NOT NULL,
      source_digest TEXT NOT NULL,
      source_validity TEXT NOT NULL DEFAULT 'unknown' CHECK (source_validity IN ('unknown', 'valid', 'stale', 'invalid')),
      observed_at TEXT,
      valid_until TEXT,
      details TEXT NOT NULL DEFAULT '{}',
      provenance TEXT NOT NULL DEFAULT '{}',
      created_by TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (knowledge_id) REFERENCES knowledge(id) ON DELETE CASCADE,
      FOREIGN KEY (revision_id) REFERENCES knowledge_revision(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS knowledge_evidence_knowledge_idx
      ON knowledge_evidence(knowledge_id, revision_id);

    CREATE TABLE IF NOT EXISTS knowledge_link (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      from_knowledge_id TEXT NOT NULL,
      to_knowledge_id TEXT NOT NULL,
      link_type TEXT NOT NULL CHECK (link_type IN ('related_to', 'supports', 'contradicts', 'supersedes', 'reverts', 'derived_from', 'references', 'depends_on', 'adapts', 'conflicts_with')),
      evidence TEXT,
      provenance TEXT NOT NULL DEFAULT '{}',
      created_by TEXT,
      created_at TEXT NOT NULL,
      UNIQUE (workspace_id, from_knowledge_id, to_knowledge_id, link_type),
      CHECK (from_knowledge_id <> to_knowledge_id),
      FOREIGN KEY (from_knowledge_id) REFERENCES knowledge(id) ON DELETE CASCADE,
      FOREIGN KEY (to_knowledge_id) REFERENCES knowledge(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS knowledge_use (
      id TEXT PRIMARY KEY,
      knowledge_id TEXT NOT NULL,
      revision_id TEXT,
      workspace_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      episode_id TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('decisive', 'partial', 'ineffective')),
      verification_level TEXT NOT NULL DEFAULT 'medium' CHECK (verification_level IN ('high', 'medium')),
      applied_summary TEXT NOT NULL,
      verification_evidence TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (knowledge_id) REFERENCES knowledge(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS knowledge_use_item_idx ON knowledge_use(knowledge_id);

    CREATE TABLE IF NOT EXISTS knowledge_conflict (
      id TEXT PRIMARY KEY,
      knowledge_id TEXT NOT NULL,
      revision_id TEXT,
      workspace_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      episode_id TEXT,
      conflict_summary TEXT NOT NULL,
      evidence TEXT NOT NULL,
      incompatible INTEGER NOT NULL DEFAULT 1 CHECK (incompatible IN (0, 1)),
      created_at TEXT NOT NULL,
      FOREIGN KEY (knowledge_id) REFERENCES knowledge(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS knowledge_conflict_item_idx ON knowledge_conflict(knowledge_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
      title,
      summary,
      content,
      tags
    );

    CREATE TABLE IF NOT EXISTS knowledge_pending_queue (
      id TEXT PRIMARY KEY,
      operation TEXT NOT NULL CHECK (operation IN ('remember', 'link', 'record_use', 'report_conflict', 'sync')),
      workspace_id TEXT NOT NULL DEFAULT 'default',
      knowledge_id TEXT,
      origin_id TEXT,
      remote_id TEXT,
      payload TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'in_flight', 'synced', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS knowledge_pending_status_idx
      ON knowledge_pending_queue(status, updated_at);

    CREATE TABLE IF NOT EXISTS evidence_ledger (
      id TEXT PRIMARY KEY,
      adapter TEXT NOT NULL,
      session_id TEXT NOT NULL,
      turn INTEGER,
      event_type TEXT NOT NULL,
      repository_id TEXT,
      source_ref TEXT NOT NULL,
      excerpt TEXT NOT NULL,
      excerpt_digest TEXT NOT NULL,
      truncated INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0, 1)),
      exit_status TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS evidence_ledger_session_idx ON evidence_ledger(session_id);

    CREATE TABLE IF NOT EXISTS knowledge_sync_state (
      workspace_id TEXT PRIMARY KEY,
      last_seq INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS knowledge_operations (
      operation_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (operation_id, workspace_id)
    );
  `);
  // Keep additive local migrations safe for databases created by an earlier
  // build of the private knowledge pilot.
  addColumn(db, "knowledge", "deleted_at", "TEXT");
  addColumn(db, "knowledge", "incompatible", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "knowledge_revision", "incompatible", "INTEGER NOT NULL DEFAULT 0");
  migrateKnowledgeEnums(db);
  // Trust independence derives from the creating installation. Backfill from
  // the `agent:<installationId>` default source_ref; other rows stay unknown.
  if (!hasColumn(db, "knowledge", "author_installation_id")) {
    db.exec("ALTER TABLE knowledge ADD COLUMN author_installation_id TEXT");
    db.exec(
      "UPDATE knowledge SET author_installation_id = NULLIF(substr(source_ref, 7), '') WHERE source_ref GLOB 'agent:*'",
    );
  }
  addColumn(db, "knowledge_use", "revision_id", "TEXT");
  addColumn(db, "knowledge_conflict", "revision_id", "TEXT");
  addColumn(db, "knowledge_pending_queue", "workspace_id", "TEXT NOT NULL DEFAULT 'default'");
  // JSON CodeAnchor[] (code-anchors.ts): files the note depends on. Local only.
  addColumn(db, "knowledge", "code_anchors", "TEXT NOT NULL DEFAULT '[]'");
  // 'retract' or 'delete' while the server may still hold a copy it was not told about.
  addColumn(db, "knowledge", "withdrawn_op", "TEXT");
  // Fingerprint of the server and credential a remote mirror belongs to.
  addColumn(db, "knowledge_sync_state", "account", "TEXT");
  // Server URL and the workspace id it reported; outlives key rotation.
  addColumn(db, "knowledge_sync_state", "remote_workspace", "TEXT");
  // Hosted revision the mirrored content is based on; behind current_revision
  // while edits made offline wait in the queue.
  if (!hasColumn(db, "knowledge", "remote_revision")) {
    addColumn(db, "knowledge", "remote_revision", "INTEGER");
    db.exec(`
      UPDATE knowledge SET remote_revision = current_revision
        WHERE remote_id IS NOT NULL AND id NOT IN (
          SELECT knowledge_id FROM knowledge_pending_queue
            WHERE operation = 'sync' AND status <> 'synced' AND knowledge_id IS NOT NULL);
      -- The feed now carries note content: pull it again from the start.
      UPDATE knowledge_sync_state SET last_seq = 0;
    `);
  }
}

/**
 * SQLite cannot alter a CHECK constraint: when a database predates the
 * `retracted` lifecycle status, rebuild the two knowledge tables in place,
 * copying every row (plan §3.6 retract semantics).
 */
function migrateKnowledgeEnums(db: LocalDb) {
  const statuses =
    "('provisional', 'verified', 'needs_revalidation', 'disputed', 'superseded', 'reverted', 'retracted', 'legacy')";
  const kinds = "('fix', 'fact', 'decision', 'runbook', 'entity')";
  const needsRebuild = (table: string, column: string, mustInclude: string) => {
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) as { sql?: string } | undefined;
    return Boolean(row?.sql?.includes(`${column} IN`) && !row.sql?.includes(mustInclude));
  };

  // Rebuild the child table before its parent: renaming the parent rewrites
  // the child's foreign key to the old table's new name. Foreign key
  // enforcement stays off for the duration of either rebuild.
  if (
    needsRebuild("knowledge_revision", "status", "'retracted'") ||
    needsRebuild("knowledge_revision", "kind", "'fix'")
  ) {
    db.pragma("foreign_keys = OFF");
    // Without legacy_alter_table, RENAME rewrites other tables' references
    // to the renamed table, which would repoint the child's foreign key at
    // the dropped _old table.
    db.pragma("legacy_alter_table = ON");
    try {
      const write = db.transaction(() => {
        db.prepare("DROP INDEX IF EXISTS knowledge_revision_workspace_idx").run();
        db.prepare("DROP INDEX IF EXISTS knowledge_revision_knowledge_idx").run();
        db.prepare("ALTER TABLE knowledge_revision RENAME TO knowledge_revision_old").run();
        db.prepare(
          `CREATE TABLE knowledge_revision (
            id TEXT PRIMARY KEY,
            knowledge_id TEXT NOT NULL,
            workspace_id TEXT NOT NULL,
            revision INTEGER NOT NULL,
            scope TEXT NOT NULL CHECK (scope IN ('workspace', 'repository')),
            repository_id TEXT,
            kind TEXT NOT NULL CHECK (kind IN ${kinds}),
            status TEXT NOT NULL CHECK (status IN ${statuses}),
            title TEXT NOT NULL,
            summary TEXT,
            content TEXT NOT NULL,
            provenance TEXT NOT NULL DEFAULT '{}',
            source_digest TEXT NOT NULL,
            source_ref TEXT,
            source_validity TEXT NOT NULL DEFAULT 'unknown' CHECK (source_validity IN ('unknown', 'valid', 'stale', 'invalid')),
            source_observed_at TEXT,
            source_valid_from TEXT,
            source_valid_until TEXT,
            source_checked_at TEXT,
            incompatible INTEGER NOT NULL DEFAULT 0,
            created_by TEXT,
            created_at TEXT NOT NULL,
            UNIQUE (knowledge_id, revision),
            FOREIGN KEY (knowledge_id) REFERENCES knowledge(id) ON DELETE CASCADE
          )`,
        ).run();
        db.prepare(
          `INSERT INTO knowledge_revision
             (id, knowledge_id, workspace_id, revision, scope, repository_id, kind, status,
              title, summary, content, provenance, source_digest, source_ref, source_validity,
              source_observed_at, source_valid_from, source_valid_until, source_checked_at,
              incompatible, created_by, created_at)
           SELECT id, knowledge_id, workspace_id, revision, scope, repository_id, kind, status,
              title, summary, content, provenance, source_digest, source_ref, source_validity,
              source_observed_at, source_valid_from, source_valid_until, source_checked_at,
              incompatible, created_by, created_at
           FROM knowledge_revision_old`,
        ).run();
        db.prepare("DROP TABLE knowledge_revision_old").run();
        db.prepare(
          "CREATE INDEX IF NOT EXISTS knowledge_revision_workspace_idx ON knowledge_revision(workspace_id)",
        ).run();
        db.prepare(
          "CREATE INDEX IF NOT EXISTS knowledge_revision_knowledge_idx ON knowledge_revision(knowledge_id, revision)",
        ).run();
      });
      write.immediate();
    } finally {
      db.pragma("legacy_alter_table = OFF");
      db.pragma("foreign_keys = ON");
    }
  }

  if (
    needsRebuild("knowledge", "status", "'retracted'") ||
    needsRebuild("knowledge", "kind", "'fix'")
  ) {
    db.pragma("foreign_keys = OFF");
    // Without legacy_alter_table, RENAME rewrites other tables' references
    // to the renamed table, which would repoint the child's foreign key at
    // the dropped _old table.
    db.pragma("legacy_alter_table = ON");
    try {
      const write = db.transaction(() => {
        db.prepare("DROP INDEX IF EXISTS knowledge_workspace_origin_unique").run();
        db.prepare("DROP INDEX IF EXISTS knowledge_workspace_remote_unique").run();
        db.prepare("DROP INDEX IF EXISTS knowledge_workspace_scope_idx").run();
        db.prepare("DROP INDEX IF EXISTS knowledge_kind_status_idx").run();
        db.prepare("ALTER TABLE knowledge RENAME TO knowledge_old").run();
        db.prepare(
          `CREATE TABLE knowledge (
            id TEXT PRIMARY KEY,
            origin_id TEXT,
            remote_id TEXT,
            workspace_id TEXT NOT NULL DEFAULT 'default',
            scope TEXT NOT NULL DEFAULT 'workspace' CHECK (scope IN ('workspace', 'repository')),
            repository_id TEXT,
            kind TEXT NOT NULL CHECK (kind IN ${kinds}),
            status TEXT NOT NULL DEFAULT 'provisional' CHECK (status IN ${statuses}),
            title TEXT NOT NULL,
            summary TEXT,
            current_revision INTEGER NOT NULL DEFAULT 1,
            source_digest TEXT NOT NULL,
            source_ref TEXT,
            source_validity TEXT NOT NULL DEFAULT 'unknown' CHECK (source_validity IN ('unknown', 'valid', 'stale', 'invalid')),
            source_observed_at TEXT,
            source_valid_from TEXT,
            source_valid_until TEXT,
            source_checked_at TEXT,
            deleted_at TEXT,
            incompatible INTEGER NOT NULL DEFAULT 0,
            created_by TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            CHECK (scope = 'workspace' OR repository_id IS NOT NULL),
            CHECK (current_revision > 0)
          )`,
        ).run();
        db.prepare(
          `INSERT INTO knowledge
             (id, origin_id, remote_id, workspace_id, scope, repository_id, kind, status,
              title, summary, current_revision, source_digest, source_ref, source_validity,
              source_observed_at, source_valid_from, source_valid_until, source_checked_at,
              deleted_at, incompatible, created_by, created_at, updated_at)
           SELECT id, origin_id, remote_id, workspace_id, scope, repository_id, kind, status,
              title, summary, current_revision, source_digest, source_ref, source_validity,
              source_observed_at, source_valid_from, source_valid_until, source_checked_at,
              deleted_at, incompatible, created_by, created_at, updated_at
           FROM knowledge_old`,
        ).run();
        db.prepare("DROP TABLE knowledge_old").run();
        db.prepare(
          "CREATE UNIQUE INDEX IF NOT EXISTS knowledge_workspace_origin_unique ON knowledge(workspace_id, origin_id) WHERE origin_id IS NOT NULL",
        ).run();
        db.prepare(
          "CREATE UNIQUE INDEX IF NOT EXISTS knowledge_workspace_remote_unique ON knowledge(workspace_id, remote_id) WHERE remote_id IS NOT NULL",
        ).run();
        db.prepare(
          "CREATE INDEX IF NOT EXISTS knowledge_workspace_scope_idx ON knowledge(workspace_id, scope, repository_id)",
        ).run();
        db.prepare(
          "CREATE INDEX IF NOT EXISTS knowledge_kind_status_idx ON knowledge(workspace_id, kind, status)",
        ).run();
      });
      write.immediate();
    } finally {
      db.pragma("legacy_alter_table = OFF");
      db.pragma("foreign_keys = ON");
    }
  }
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
  if (dbPath !== ":memory:") migrateLegacySemanticDb(dbPath);

  const db = new Database(dbPath);
  initializeKeywordSchema(db);
  // The local DB may contain queued credentials or workspace context. Keep the
  // database and sidecar WAL files private to the current user.
  if (dbPath !== ":memory:") {
    chmodSync(dbPath, 0o600);
    for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
      if (existsSync(sidecar)) chmodSync(sidecar, 0o600);
    }
  }

  return db;
}
