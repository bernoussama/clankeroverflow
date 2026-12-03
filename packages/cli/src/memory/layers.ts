import { existsSync } from "node:fs";

import { personalKnowledgeDbPath } from "../dream/paths";
import {
  LocalKnowledgeBackend,
  type KnowledgeBackend,
  type KnowledgeDetail,
  type KnowledgeSearchResult,
  type SearchKnowledgeInput,
} from "../mcp/knowledge";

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
  return scored.sort((a, b) => b.score - a.score).slice(0, limit).map((entry) => entry.item);
}

/** Search team and personal stores; a missing personal store means team only. */
export async function searchLayers(
  team: KnowledgeBackend,
  personal: KnowledgeBackend | undefined,
  input: SearchKnowledgeInput,
): Promise<LayeredResult[]> {
  const [teamResults, personalResults] = await Promise.all([
    team.search(input),
    personal ? personal.search(input).catch(() => []) : [],
  ]);
  return mergeLayers(teamResults, personalResults, input.limit);
}

/** Resolve an id from the team store first, then the personal store. */
export async function getFromLayers(
  team: KnowledgeBackend,
  personal: KnowledgeBackend | undefined,
  id: string,
  includeHistory?: boolean,
): Promise<LayeredDetail> {
  try {
    return { ...(await team.get(id, includeHistory)), layer: "team" };
  } catch (teamError) {
    if (!personal) throw teamError;
    try {
      return { ...(await personal.get(id, includeHistory)), layer: "personal" };
    } catch {
      throw teamError;
    }
  }
}
