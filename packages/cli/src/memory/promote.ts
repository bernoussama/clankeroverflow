import { createHash } from "node:crypto";

import type { ServerConfig } from "../mcp/config";
import type { KnowledgeBackend, LocalKnowledgeBackend } from "../mcp/knowledge";

export type PromoteOutcome =
  | { id: string; ok: true; teamId: string; reused: boolean; queued: boolean }
  | { id: string; ok: false; error: string };

/** Promotion publishes to the hosted team workspace, so it needs remote mode and a key. */
export function promotionBlocker(
  config: Pick<ServerConfig, "mode" | "apiKey">,
): string | undefined {
  if (config.mode !== "remote" || !config.apiKey) {
    return "Promotion needs remote mode with an API key (set CLANKER_API_KEY and `clanker config set mode remote`). Personal notes stay local until then.";
  }
  return undefined;
}

/** Stable per personal note, so replays hash identically and return the stored result. */
export function promotionOperationId(personalId: string) {
  return `promote-${createHash("sha256").update(personalId).digest("hex").slice(0, 32)}`;
}

/**
 * Copy personal notes into the team workspace through the normal remember
 * path. `origin_id = personal:<id>` makes this idempotent: promoting twice
 * returns the same team entry. The personal note keeps a link to it.
 * Failures are reported per id; they never abort the rest.
 */
export async function promoteNotes(input: {
  personal: LocalKnowledgeBackend;
  team: KnowledgeBackend;
  ids: string[];
  /**
   * Team repository id (config.repositoryId). Personal notes store a local
   * repo path, which is never sent: notes are repository-scoped to this id
   * when set, else workspace-scoped with no repository.
   */
  repositoryId?: string;
}): Promise<PromoteOutcome[]> {
  const repositoryId = input.repositoryId || undefined;
  const outcomes: PromoteOutcome[] = [];
  for (const id of input.ids) {
    try {
      const detail = await input.personal.get(id, false);
      const { item } = detail;
      const result = await input.team.remember({
        originId: `personal:${item.id}`,
        operationId: promotionOperationId(item.id),
        kind: item.kind,
        title: item.title,
        summary: item.summary ?? undefined,
        content: detail.content ?? null,
        sourceDigest:
          item.sourceDigest ||
          createHash("sha256")
            .update(JSON.stringify(detail.content ?? null))
            .digest("hex"),
        scope: repositoryId ? "repository" : "workspace",
        repositoryId,
        provenance: { promotedFrom: "personal", personalId: item.id },
        // Anchors name the repository and repo-relative paths, so teammates'
        // checkouts can tell when the code behind a promoted fix changed.
        codeAnchors: item.codeAnchors?.length ? item.codeAnchors : undefined,
      });
      // A queued result carries a local mirror id, not the team id; the
      // origin_id makes a later retry resolve to the real entry.
      if (!result.queued) input.personal.markPromoted(item.id, result.id);
      outcomes.push({
        id,
        ok: true,
        teamId: result.id,
        reused: result.reused ?? false,
        queued: result.queued ?? false,
      });
    } catch (error) {
      outcomes.push({
        id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return outcomes;
}
