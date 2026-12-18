import { existsSync } from "node:fs";

import { personalKnowledgeDbPath } from "../dream/paths";
import {
  LocalKnowledgeBackend,
  type KnowledgeBackend,
  type KnowledgeDetail,
  type KnowledgeSearchResult,
  type SearchKnowledgeInput,
} from "../mcp/knowledge";
import { CODE_CHANGED_RANK_PENALTY, demoteChanged } from "../mcp/code-anchors";

/** Which store a memory lives in. Personal notes never sync anywhere. */
export type MemoryLayer = "team" | "personal";

export type LayeredResult = KnowledgeSearchResult & { layer: MemoryLayer };
export type LayeredDetail = KnowledgeDetail & { layer: MemoryLayer };

/** Personal store: a plain local knowledge backend with no remote and no outbox. */
export function openPersonalBackend(home: string): LocalKnowledgeBackend {
  return new LocalKnowledgeBackend({ dbPath: personalKnowledgeDbPath(home) });
}

/** Like openPersonalBackend, but never creates the file; undefined when it is missing. */
export function openExistingPersonalBackend(home: string): LocalKnowledgeBackend | undefined {
  return existsSync(personalKnowledgeDbPath(home)) ? openPersonalBackend(home) : undefined;
}

const RRF_K = 60;

/**
 * Reciprocal-rank merge of the two stores. Team entries come first on equal
 * scores, and a personal note already promoted to the team (team origin_id
 * `personal:<id>`) is dropped so it is not listed twice.
 */
export function mergeLayers(
  team: KnowledgeSearchResult[],
  personal: KnowledgeSearchResult[],
  limit: number,
): LayeredResult[] {
  const promoted = new Set(team.map((item) => item.originId).filter(Boolean));
  const scored: Array<{ item: LayeredResult; score: number }> = [
    ...team.map((item, rank) => ({
      item: { ...item, layer: "team" as const },
      score: 1 / (RRF_K + rank + 1),
    })),
    ...personal
      .filter((item) => !promoted.has(`personal:${item.id}`))
      .map((item, rank) => ({
        item: { ...item, layer: "personal" as const },
        score: 1 / (RRF_K + rank + 1),
      })),
  ];
  // Array.prototype.sort is stable, so team (listed first) wins ties.
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.item);
}

/**
 * Search team and personal stores; a missing personal store means team only.
 * Personal notes are repo-local: only notes stored under `personalRepo` (the
 * sessions repo key of the caller's cwd) are returned, none outside a repo.
 */
export async function searchLayers(
  team: KnowledgeBackend,
  personal: KnowledgeBackend | undefined,
  input: SearchKnowledgeInput,
  personalRepo: string | null,
): Promise<LayeredResult[]> {
  // The code-changed rank penalty is applied once, after merging; per store it
  // would let a changed hit in one store outrank a fresh hit in the other.
  const demote = !input.includeStale && input.rankCodeChanged !== false;
  const perStore = {
    ...input,
    limit: demote ? Math.min(input.limit + CODE_CHANGED_RANK_PENALTY, 50) : input.limit,
    rankCodeChanged: false,
  };
  const [teamResults, personalResults] = await Promise.all([
    team.search(perStore),
    personal && personalRepo
      ? personal
          .search({ ...perStore, scope: "repository", repositoryId: personalRepo })
          .then((items) => items.filter((item) => item.repositoryId === personalRepo))
          .catch(() => [])
      : [],
  ]);
  const merged = mergeLayers(teamResults, personalResults, perStore.limit);
  return (demote ? demoteChanged(merged) : merged).slice(0, input.limit);
}

/**
 * Resolve an id from the team store first, then the personal store. A personal
 * note from another repo (or any personal note when `personalRepo` is null) is
 * reported as not found.
 */
export async function getFromLayers(
  team: KnowledgeBackend,
  personal: KnowledgeBackend | undefined,
  id: string,
  includeHistory: boolean | undefined,
  personalRepo: string | null,
): Promise<LayeredDetail> {
  try {
    return { ...(await team.get(id, includeHistory)), layer: "team" };
  } catch (teamError) {
    if (!personal || !personalRepo) throw teamError;
    try {
      const detail = await personal.get(id, includeHistory);
      if (detail.item.repositoryId !== personalRepo) throw teamError;
      return { ...detail, layer: "personal" };
    } catch {
      throw teamError;
    }
  }
}
