import { basename } from "node:path";

import type { LocalKnowledgeBackend } from "../mcp/knowledge";
import { refreshLock } from "../sessions/capture";
import type { SessionsDb } from "../sessions/store";
import { applyOps, emptyCounts, type ApplyCounts } from "./apply";
import { renderIndex, writeIndexFile, type IndexLine } from "./index-file";
import { listPersonalNotes, type NoteView } from "./notes";
import { dreamWorkDir, memoryIndexPath } from "./paths";
import { buildPrompt } from "./prompt";
import type { DreamRunner } from "./runners";
import { dreamJsonSchema, parseDreamOutput, type DreamOutput } from "./schema";
import {
  advanceWatermark,
  DEFAULT_BATCH_CHARS,
  ensureDreamState,
  getDreamState,
  nextBatch,
  pendingRepos,
  type Batch,
} from "./state";

export type DreamOptions = {
  home: string;
  db: SessionsDb;
  runner: DreamRunner;
  /** Personal store path; the backend is only opened when something is applied. */
  personalDbPath: string;
  openBackend: () => LocalKnowledgeBackend;
  /** Restrict to these repos; default is every repo with new messages. */
  repos?: string[];
  dryRun?: boolean;
  maxBatches?: number;
  budgetChars?: number;
  provenance: { agent: string; model: string };
  now?: () => Date;
  /** Called between batches (e.g. to refresh the lock). */
  onProgress?: (line: string) => void;
  lockPath?: string;
};

export type BatchReport = {
  repo: string;
  messages: number;
  output: DreamOutput;
  counts: ApplyCounts;
  errors: string[];
};

export type DreamReport = {
  batches: BatchReport[];
  /** Set when the run stopped early because a model call or response failed. */
  error: string | null;
};

const MAX_ATTEMPTS = 2;

/** One model call, retried once when the response is not valid JSON of the right shape. */
async function askModel(
  runner: DreamRunner,
  prompt: string,
  batch: Batch,
  notes: NoteView[],
): Promise<DreamOutput> {
  const known = {
    messages: new Set(batch.messages.map((m) => m.alias)),
    notes: new Set(notes.map((n) => n.alias)),
  };
  let last: unknown;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      return parseDreamOutput(await runner(prompt, dreamJsonSchema), known);
    } catch (error) {
      last = error;
    }
  }
  throw new Error(`invalid dream response: ${last instanceof Error ? last.message : String(last)}`);
}

/** Index lines for the final state of the repo's notes; refs to dead notes are dropped. */
function indexLines(
  output: DreamOutput,
  notes: NoteView[],
  createdByIdx: Map<number, string>,
  retractedIds: Set<string>,
): IndexLine[] {
  const byAlias = new Map(notes.map((n) => [n.alias, n.id]));
  const lines: IndexLine[] = [];
  for (const entry of output.index) {
    const created = /^op(\d+)$/.exec(entry.noteRef);
    const noteId = created ? createdByIdx.get(Number(created[1])) : byAlias.get(entry.noteRef);
    if (noteId && !retractedIds.has(noteId)) lines.push({ text: entry.text, noteId });
  }
  return lines;
}

/**
 * Dream every pending repo, oldest messages first, in bounded batches. After
 * each applied batch the watermark advances (one statement), so an interrupted
 * run resumes where it stopped; a replayed batch reuses notes by origin id.
 * With `dryRun` nothing is written and the watermark is tracked in memory.
 */
export async function runDream(options: DreamOptions): Promise<DreamReport> {
  const now = options.now ?? (() => new Date());
  const excluded = dreamWorkDir(options.home);
  const maxBatches = options.maxBatches ?? 5;
  const budget = options.budgetChars ?? DEFAULT_BATCH_CHARS;
  ensureDreamState(options.db);

  const wanted = options.repos ? new Set(options.repos) : null;
  const repos = pendingRepos(options.db, excluded)
    .map((r) => r.repo)
    .filter((repo) => !wanted || wanted.has(repo));

  const report: DreamReport = { batches: [], error: null };
  let done = 0;
  let backend: LocalKnowledgeBackend | undefined;
  try {
    for (const repo of repos) {
      let after = getDreamState(options.db, repo).lastIngestSeq;
      while (done < maxBatches) {
        const batch = nextBatch(options.db, repo, after, excluded, budget);
        if (!batch) break;
        const notes = listPersonalNotes(options.personalDbPath, repo);
        const prompt = buildPrompt({ repoName: basename(repo), notes, batch });
        options.onProgress?.(`${repo}: ${batch.messages.length} messages`);
        if (options.lockPath) refreshLock(options.lockPath);

        let output: DreamOutput;
        try {
          output = await askModel(options.runner, prompt, batch, notes);
        } catch (error) {
          report.error = error instanceof Error ? error.message : String(error);
          return report;
        }

        let counts = emptyCounts();
        let errors: string[] = [];
        if (!options.dryRun) {
          backend ??= options.openBackend();
          const applied = await applyOps(
            { backend, repo, batch, notes, provenance: options.provenance },
            output.ops,
          );
          counts = applied.counts;
          errors = applied.errors;
          const lines = indexLines(output, notes, applied.createdByIdx, applied.retractedIds);
          const { content } = renderIndex(lines);
          // An empty index would erase a good one; keep the old file instead.
          if (content) writeIndexFile(memoryIndexPath(options.home, repo, "personal"), content);
          advanceWatermark(options.db, repo, batch.toSeq, now());
        }
        after = batch.toSeq;
        done += 1;
        report.batches.push({ repo, messages: batch.messages.length, output, counts, errors });
      }
    }
  } finally {
    backend?.close();
  }
  return report;
}
