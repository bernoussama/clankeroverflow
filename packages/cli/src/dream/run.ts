import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

import type { LocalKnowledgeBackend } from "../mcp/knowledge";
import { refreshLock } from "../sessions/capture";
import type { SessionsDb } from "../sessions/store";
import { checkOps, type CheckOptions } from "./check";
import { applyOps, emptyCounts, type ApplyCounts, type LiveNote } from "./apply";
import { renderIndex, writeIndexFile, type IndexLine } from "./index-file";
import { listPersonalNotes, type NoteView } from "./notes";
import { dataDir, dreamWorkDir, memoryIndexPath } from "./paths";
import { buildPrompt, retryPrompt } from "./prompt";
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
  /** Grounding check after each model response (see check.ts); off when absent. */
  checker?: DreamRunner;
  checkOptions?: CheckOptions;
  /** Personal store path; the backend is only opened when something is applied. */
  personalDbPath: string;
  openBackend: () => LocalKnowledgeBackend;
  /** Restrict to these repos; default is every repo with new messages. */
  repos?: string[];
  dryRun?: boolean;
  maxBatches?: number;
  budgetChars?: number;
  /** Repos dreamed at the same time; batches within a repo stay in order. Default 1. */
  concurrency?: number;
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
  /** Grounding check: ops dropped whole, and sentences trimmed from kept notes. */
  check: { dropped: number; trimmedSentences: number; titleDrops: number } | null;
  /** False when the batch must be retried: ops failed and nothing applied. */
  advanced: boolean;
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
    messages: new Map(batch.messages.map((m) => [m.alias, m.kind])),
    notes: new Set(notes.map((n) => n.alias)),
  };
  let last: unknown;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      return parseDreamOutput(await runner(retryPrompt(prompt, last), dreamJsonSchema), known);
    } catch (error) {
      last = error;
    }
  }
  throw new Error(`invalid dream response: ${last instanceof Error ? last.message : String(last)}`);
}

/** Personal index line: built from the note's kind and title, never from model text. */
export function personalIndexText(note: LiveNote) {
  return `${note.kind}: ${note.title}`;
}

/** Index lines in the model's chosen order; refs to notes that are not live are dropped. */
function indexLines(
  output: DreamOutput,
  notes: NoteView[],
  createdByIdx: Map<number, string>,
  live: Map<string, LiveNote>,
): IndexLine[] {
  const byAlias = new Map(notes.map((n) => [n.alias, n.id]));
  const lines: IndexLine[] = [];
  for (const ref of output.index) {
    const created = /^op(\d+)$/.exec(ref);
    const noteId = created ? createdByIdx.get(Number(created[1])) : byAlias.get(ref);
    const note = noteId ? live.get(noteId) : undefined;
    if (noteId && note && !lines.some((l) => l.noteId === noteId)) {
      lines.push({ text: personalIndexText(note), noteId });
    }
  }
  return lines;
}

/** Append one JSON line per batch to dataDir/dream.log: counts only, no content or paths. */
function logBatch(home: string, entry: Record<string, unknown>) {
  try {
    mkdirSync(dataDir(home), { recursive: true });
    appendFileSync(join(dataDir(home), "dream.log"), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch {
    // Logging is best-effort.
  }
}

const repoHash = (repo: string) => createHash("sha256").update(repo).digest("hex").slice(0, 16);

/**
 * Dream every pending repo, oldest messages first, in bounded batches. After
 * each applied batch the watermark advances (one statement), so an interrupted
 * run resumes where it stopped; a replayed batch reuses notes by origin id. A
 * batch whose ops all failed does not advance; the repo is retried next run.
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
  // Batches started, across all repos; reserved before each model call so workers share maxBatches.
  let started = 0;
  let backend: LocalKnowledgeBackend | undefined;

  const dreamRepo = async (repo: string) => {
    let after = getDreamState(options.db, repo).lastIngestSeq;
    while (started < maxBatches && !report.error) {
      const batch = nextBatch(options.db, repo, after, excluded, budget);
      if (!batch) break;
      started += 1;
      const notes = listPersonalNotes(options.personalDbPath, repo);
      const prompt = buildPrompt({ repoName: basename(repo), notes, batch });
      options.onProgress?.(`${repo}: ${batch.messages.length} messages`);
      if (options.lockPath) refreshLock(options.lockPath);

      let output: DreamOutput;
      let check: BatchReport["check"] = null;
      try {
        output = await askModel(options.runner, prompt, batch, notes);
        if (options.checker) {
          const checked = await checkOps(options.checker, output.ops, batch, options.checkOptions);
          output = { ...output, ops: checked.ops };
          check = {
            dropped: checked.dropped,
            trimmedSentences: checked.trimmedSentences,
            titleDrops: checked.titleDrops,
          };
        }
      } catch (error) {
        report.error ??= error instanceof Error ? error.message : String(error);
        logBatch(options.home, {
          at: now().toISOString(),
          repo: repoHash(repo),
          messages: batch.messages.length,
          modelError: true,
          advanced: false,
        });
        return;
      }

      let counts = emptyCounts();
      let errors: string[] = [];
      let advanced = true;
      if (!options.dryRun) {
        backend ??= options.openBackend();
        const applied = await applyOps(
          { backend, repo, batch, notes, provenance: options.provenance },
          output.ops,
        );
        counts = applied.counts;
        errors = applied.errors;
        const { content } = renderIndex(
          indexLines(output, notes, applied.createdByIdx, applied.live),
        );
        const indexPath = memoryIndexPath(options.home, repo, "personal");
        if (content) writeIndexFile(indexPath, content);
        // No index and no live notes left: a stale file would keep injecting dead notes.
        else if (listPersonalNotes(options.personalDbPath, repo, 1).length === 0) {
          rmSync(indexPath, { force: true });
        }
        // Otherwise keep the previous file rather than erasing a good one.
        const changed = counts.remembered + counts.revised + counts.retracted;
        advanced = !(counts.failed > 0 && changed === 0);
        if (advanced) advanceWatermark(options.db, repo, batch.toSeq, now());
      }
      logBatch(options.home, {
        at: now().toISOString(),
        repo: repoHash(repo),
        dryRun: Boolean(options.dryRun),
        messages: batch.messages.length,
        ops: output.ops.length,
        rejected: output.rejected.length,
        indexRefs: output.index.length,
        checkDropped: check?.dropped ?? null,
        checkTrimmed: check?.trimmedSentences ?? null,
        checkTitleDrops: check?.titleDrops ?? null,
        ...counts,
        advanced,
      });
      report.batches.push({
        repo,
        messages: batch.messages.length,
        output,
        counts,
        errors,
        check,
        advanced,
      });
      // Retrying the same batch now would fail the same way; leave it for the next run.
      if (!advanced) break;
      after = batch.toSeq;
    }
  };

  const queue = [...repos];
  const worker = async () => {
    for (let repo = queue.shift(); repo !== undefined && !report.error; repo = queue.shift())
      await dreamRepo(repo);
  };
  try {
    const workers = Math.max(1, Math.min(options.concurrency ?? 1, repos.length));
    await Promise.all(Array.from({ length: workers }, worker));
  } finally {
    backend?.close();
  }
  return report;
}
