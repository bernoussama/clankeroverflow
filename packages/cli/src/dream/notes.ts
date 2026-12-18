import { existsSync } from "node:fs";

import { openLocalDb } from "../mcp/local-db";

export const NOTE_CONTENT_CHARS = 800;
export const MAX_NOTES_IN_PROMPT = 100;

export type NoteView = {
  /** Short id the model cites (`n1`, `n2`, ...). */
  alias: string;
  id: string;
  kind: string;
  title: string;
  content: string;
  revision: number;
};

/**
 * Live personal notes for one repo, most recently updated first. Reads the
 * store directly (read-only query) and never creates the file.
 */
export function listPersonalNotes(
  dbPath: string,
  repo: string,
  limit = MAX_NOTES_IN_PROMPT,
): NoteView[] {
  if (!existsSync(dbPath)) return [];
  const db = openLocalDb(dbPath);
  try {
    const rows = db
      .prepare(
        `SELECT k.id, k.kind, k.title, k.current_revision AS revision, r.content
           FROM knowledge k
           JOIN knowledge_revision r ON r.knowledge_id = k.id AND r.revision = k.current_revision
          WHERE k.repository_id = ? AND k.deleted_at IS NULL
            AND k.status NOT IN ('retracted', 'superseded', 'reverted')
          ORDER BY k.updated_at DESC
          LIMIT ?`,
      )
      .all(repo, limit) as Array<{
      id: string;
      kind: string;
      title: string;
      revision: number;
      content: string;
    }>;
    return rows.map((row, i) => ({
      alias: `n${i + 1}`,
      id: row.id,
      kind: row.kind,
      title: row.title,
      content: contentText(row.content).slice(0, NOTE_CONTENT_CHARS),
      revision: row.revision,
    }));
  } finally {
    db.close();
  }
}

/** Revision content is stored as JSON; dream notes are plain strings. */
function contentText(stored: string) {
  try {
    const value = JSON.parse(stored) as unknown;
    return typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    return stored;
  }
}
