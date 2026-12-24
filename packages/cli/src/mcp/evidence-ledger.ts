import { randomUUID } from "node:crypto";

import {
  EvidenceError,
  excerptDigest,
  byteLength,
  resolveEvidence,
  EXCERPT_MAX_BYTES,
  type EvidenceDigest,
  type EvidenceEvent,
} from "@clankeroverflow/memory-core";

import { openLocalDb, type LocalDb } from "./local-db";

/**
 * Evidence ledger collector (plan §3.4).
 *
 * Adapter events land here with collector-computed digests over canonical
 * excerpts. Agents reference evidence IDs; the collector — never the model —
 * computes the digest. Unreferenced evidence expires after 30 days; evidence
 * referenced by a retained revision persists with it.
 */

const LEDGER_RETENTION_DAYS = 30;

export type RecordEvidenceInput = {
  adapter: string;
  sessionId: string;
  turn?: number | null;
  eventType: string;
  repositoryId?: string | null;
  sourceRef: string;
  excerpt: string;
  exitStatus?: string | null;
};

export class EvidenceLedger {
  constructor(private readonly db: LocalDb) {}

  /**
   * Record one adapter event. Excerpts over the 2 KiB limit are stored
   * truncated and flagged: truncated evidence can never verify content.
   */
  record(input: RecordEvidenceInput): EvidenceEvent {
    const id = `evt_${randomUUID()}`;
    const truncated = byteLength(input.excerpt) > EXCERPT_MAX_BYTES;
    const excerpt = truncated
      ? Buffer.from(input.excerpt, "utf8").subarray(0, EXCERPT_MAX_BYTES).toString("utf8")
      : input.excerpt;
    this.db
      .prepare(
        `INSERT INTO evidence_ledger
           (id, adapter, session_id, turn, event_type, repository_id, source_ref,
            excerpt, excerpt_digest, truncated, exit_status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.adapter,
        input.sessionId,
        input.turn ?? null,
        input.eventType,
        input.repositoryId ?? null,
        input.sourceRef,
        excerpt,
        excerptDigest(excerpt),
        truncated ? 1 : 0,
        input.exitStatus ?? null,
        new Date().toISOString(),
      );
    const stored = this.get(id);
    if (!stored) throw new EvidenceError(`Failed to persist evidence ${id}`);
    return stored;
  }

  get(id: string): EvidenceEvent | undefined {
    const row = this.db.prepare("SELECT * FROM evidence_ledger WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    return {
      id: String(row.id),
      adapter: String(row.adapter),
      sessionId: String(row.session_id),
      turn: row.turn == null ? null : Number(row.turn),
      eventType: String(row.event_type),
      repositoryId: row.repository_id == null ? null : String(row.repository_id),
      sourceRef: String(row.source_ref),
      excerpt: String(row.excerpt),
      truncated: Number(row.truncated) === 1,
      exitStatus: row.exit_status == null ? null : String(row.exit_status),
      createdAt: String(row.created_at),
    };
  }

  /** Resolve evidence references into collector-computed digests. */
  resolve(refs: readonly string[], sessionId: string): EvidenceDigest[] {
    return resolveEvidence(refs, { sessionId }, (id) => this.get(id));
  }

  /**
   * Purge unreferenced evidence older than the retention window. Evidence
   * whose ID is embedded in a retained revision's provenance persists.
   */
  purgeExpired(now: Date = new Date()): number {
    const cutoff = new Date(now.getTime() - LEDGER_RETENTION_DAYS * 24 * 60 * 60 * 1_000);
    const result = this.db
      .prepare(
        `DELETE FROM evidence_ledger
          WHERE created_at < ?
            AND id NOT IN (
              SELECT json_extract(value, '$.id')
              FROM knowledge_revision, json_each(json_extract(knowledge_revision.provenance, '$.evidence'))
              WHERE json_valid(json_extract(knowledge_revision.provenance, '$.evidence'))
            )`,
      )
      .run(cutoff.toISOString());
    return result.changes;
  }
}

/**
 * Recent ledger evidence IDs for one session, newest first. Used by the
 * Stop-hook checkpoint so the agent can cite evidence it produced instead
 * of asserting digests. Best-effort: a missing knowledge database simply
 * yields no refs.
 */
export function recentEvidenceIdsForSession(
  dbPath: string,
  sessionId: string,
  limit = 8,
): string[] {
  try {
    const db = openLocalDb(dbPath);
    try {
      if (
        !db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='evidence_ledger'")
          .get()
      ) {
        return [];
      }
      const rows = db
        .prepare(
          "SELECT id FROM evidence_ledger WHERE session_id = ? ORDER BY created_at DESC LIMIT ?",
        )
        .all(sessionId, limit) as Array<{ id: string }>;
      return rows.map((row) => row.id);
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}
