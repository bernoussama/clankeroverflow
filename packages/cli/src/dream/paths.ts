import { createHash } from "node:crypto";
import { join } from "node:path";

/**
 * Shared file locations for dreaming, promotion, and index injection.
 * See docs/plans/2026-12-03-dreaming-and-promotion.md.
 */

export type IndexLayer = "personal" | "team";

/** Data directory shared with sessions.db and the solutions database. */
export function dataDir(home: string) {
  return join(home, ".local", "share", "clankeroverflow");
}

/** Personal knowledge store written by dreaming; never synced. */
export function personalKnowledgeDbPath(home: string) {
  return join(dataDir(home), "personal.sqlite");
}

/** Working directory for headless dream runs; capture always ignores it. */
export function dreamWorkDir(home: string) {
  return join(dataDir(home), "dream-work");
}

/** Injected index for one repo and layer. `repoKey` is the sessions repo key. */
export function memoryIndexPath(home: string, repoKey: string, layer: IndexLayer) {
  const hash = createHash("sha256").update(repoKey).digest("hex").slice(0, 16);
  return join(dataDir(home), "memory", hash, `${layer}.md`);
}

/** Set on dream runs so hook-event exits immediately (no recursion). */
export const HOOKS_DISABLED_ENV = "CLANKER_HOOKS_DISABLED";

/** Index size limits (plan: small on purpose). */
export const INDEX_MAX_LINES = 200;
export const INDEX_MAX_BYTES = 25 * 1024;
