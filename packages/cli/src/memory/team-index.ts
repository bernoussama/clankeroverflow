import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";

import { renderIndex, writeIndexFile, type IndexLine } from "../dream/index-file";
import { INDEX_MAX_LINES, memoryIndexPath } from "../dream/paths";
import type { ServerConfig } from "../mcp/config";
import { createKnowledgeBackend, LocalKnowledgeBackend, type KnowledgeSearchResult } from "../mcp/knowledge";
import { repoKey } from "../sessions/repo-key";

const firstSentence = (text: string) => /^.*?[.!?](?=\s|$)/s.exec(text.trim())?.[0] ?? text.trim();

/** `<title or first sentence of the summary>` for one team note. */
export function teamIndexText(item: Pick<KnowledgeSearchResult, "title" | "summary">) {
  return item.title.trim() || firstSentence(item.summary ?? "");
}

/**
 * Write (or remove, when nothing qualifies) the team index for one repo from the
 * local team store: the synced mirror in remote mode, the local store in local
 * mode. Deterministic; no network and no model.
 */
export function writeTeamIndex(options: {
  home: string;
  /** Sessions repo key; selects the index file. */
  repo: string;
  /** Team repository id for repository-scoped notes; workspace-scoped notes are always included. */
  repositoryId?: string;
  store: Pick<LocalKnowledgeBackend, "listForIndex">;
}) {
  const items = options.store.listForIndex({
    repositoryId: options.repositoryId || undefined,
    limit: INDEX_MAX_LINES * 2,
  });
  const lines: IndexLine[] = items.map((item) => ({ text: teamIndexText(item), noteId: item.id }));
  const { content } = renderIndex(lines);
  const path = memoryIndexPath(options.home, options.repo, "team");
  if (content) writeIndexFile(path, content);
  else rmSync(path, { force: true });
  return { path, entries: content ? content.split("\n").length - 1 : 0 };
}

/**
 * Refresh the team index of the repo containing `cwd`. Best-effort: runs at the
 * end of background capture/dream, so it never throws and never creates the
 * knowledge database.
 */
export function refreshTeamIndexSafely(
  config: Pick<ServerConfig, "localDbPath" | "workspaceId" | "repositoryId">,
  home = process.env.HOME ?? homedir(),
  cwd = process.cwd(),
) {
  try {
    const repo = repoKey(cwd);
    if (!repo || !existsSync(config.localDbPath)) return null;
    const store = new LocalKnowledgeBackend({
      dbPath: config.localDbPath,
      workspaceId: config.workspaceId || "local",
    });
    try {
      return writeTeamIndex({ home, repo, repositoryId: config.repositoryId, store });
    } finally {
      store.close();
    }
  } catch {
    return null;
  }
}

/** Feed pages pulled per sync at most; each page holds up to 100 notes. */
const MAX_SYNC_PAGES = 200;

/**
 * Remote mode: push queued knowledge writes, then pull the hosted feed into
 * the local mirror until it is caught up, so search fallback and the team
 * index see what other machines and teammates saved (anchors included).
 * Null in local mode or without an API key.
 */
export async function syncKnowledgeMirror(
  config: ServerConfig,
): Promise<{ pushed: number; remaining: number; pulled: number } | null> {
  if (config.mode !== "remote" || !config.apiKey) return null;
  // The server picks the workspace from the credential, not from config, so
  // a mirror filled under one account must not be flushed or pulled under
  // another.
  const account = createHash("sha256")
    .update(`${config.serverUrl}\0${config.apiKey}`)
    .digest("hex")
    .slice(0, 32);
  const store = new LocalKnowledgeBackend({ dbPath: config.localDbPath, workspaceId: config.workspaceId || "local" });
  let owned: boolean;
  try {
    owned = store.claimAccount(account);
  } finally {
    store.close();
  }
  if (!owned) {
    throw new Error(
      "The local knowledge mirror belongs to another server or API key; not syncing it. Set remote.workspaceId to a different value for this account.",
    );
  }
  const backend = createKnowledgeBackend(config, "remote");
  try {
    const outbox = (await backend.syncPending?.()) ?? { synced: 0, remaining: 0 };
    let pulled = 0;
    for (let page = 0; page < MAX_SYNC_PAGES && backend.sync; page++) {
      const result = await backend.sync({ limit: 100 });
      pulled += result.items.length;
      if (!result.hasMore) break;
    }
    return { pushed: outbox.synced, remaining: outbox.remaining, pulled };
  } finally {
    backend.close?.();
  }
}
