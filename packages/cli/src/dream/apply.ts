import { createHash } from "node:crypto";

import { EXCERPT_MAX_BYTES } from "@clankeroverflow/memory-core";

import { anchorFiles, MAX_CODE_ANCHORS, type CodeAnchor } from "../mcp/code-anchors";
import { violatesDenyList, type LocalKnowledgeBackend } from "../mcp/knowledge";
import { NOTE_CONTENT_CHARS, type NoteView } from "./notes";
import type { DreamOp } from "./schema";
import type { Batch, BatchMessage } from "./state";

export type ApplyCounts = {
  remembered: number;
  revised: number;
  retracted: number;
  /** remember matched a live dream note with the same kind, title and content. */
  duplicates: number;
  /** Skipped by the knowledge deny-list. */
  denied: number;
  /** revise/retract of a note that changed or went away since the prompt was built. */
  conflicts: number;
  /** Unexpected errors. */
  failed: number;
};

/** A live note after this batch, for rendering the index. */
export type LiveNote = { kind: string; title: string };

export type ApplyResult = {
  counts: ApplyCounts;
  /** Note id behind each applied remember op, by op idx (for index `op<k>` refs). */
  createdByIdx: Map<number, string>;
  /** Live notes this batch knows of (prompt notes and remembered ones, minus retracted), by id. */
  live: Map<string, LiveNote>;
  errors: string[];
};

export const emptyCounts = (): ApplyCounts => ({
  remembered: 0,
  revised: 0,
  retracted: 0,
  duplicates: 0,
  denied: 0,
  conflicts: 0,
  failed: 0,
});

/** Clip to the ledger's excerpt limit on a character boundary so it is never flagged truncated. */
function clipExcerpt(text: string) {
  let out = text;
  while (Buffer.byteLength(out) > EXCERPT_MAX_BYTES)
    out = out.slice(0, Math.floor(out.length * 0.9));
  return out;
}

const RETIRED = new Set(["retracted", "superseded", "reverted"]);
const MAX_GENERATIONS = 100;

/**
 * Origin id for a new dream note: stable per (repo, kind, title) so a replay
 * after a crash reuses the note instead of duplicating it. When that origin
 * belongs to a retired (retracted, superseded, reverted or deleted) note, a
 * generation suffix gives the new note a fresh origin instead of resurrecting it.
 */
function originIdFor(backend: LocalKnowledgeBackend, repo: string, kind: string, title: string) {
  const base = `dream:${createHash("sha256").update(`${repo}\0${kind}\0${title.toLowerCase()}`).digest("hex").slice(0, 32)}`;
  for (let gen = 0; gen < MAX_GENERATIONS; gen++) {
    const originId = gen === 0 ? base : `${base}:${gen}`;
    const existing = backend.originStatus(originId);
    if (!existing || (!existing.deleted && !RETIRED.has(existing.status))) return originId;
  }
  throw new Error("too many retired notes with this title");
}

const EDIT_TOOL = /edit|write|patch/i;

/**
 * Paths a file-editing tool call names: Claude's file_path/notebook_path in
 * the stored JSON, Codex apply_patch file headers (a move's destination
 * included; its missing source is skipped when hashing). Regex, not JSON.parse,
 * because stored tool text may be capped mid-object.
 */
export function editedPaths(message: Pick<BatchMessage, "kind" | "toolName" | "text">): string[] {
  if (message.kind !== "tool_call" || !EDIT_TOOL.test(message.toolName ?? "")) return [];
  const out: string[] = [];
  for (const m of message.text.matchAll(/"(?:file_path|notebook_path)":"((?:[^"\\]|\\.)*)"/g)) {
    try {
      out.push(JSON.parse(`"${m[1]}"`) as string);
    } catch {
      // A path cut by the cap is not usable.
    }
  }
  for (const m of message.text.matchAll(/^\*\*\* (?:Update File|Add File|Move to): (.+)$/gm))
    out.push(m[1]!.trim());
  return out;
}

const STALE = /revision is stale|Knowledge item not found/;
const titleKey = (kind: string, title: string) => `${kind}\0${title.trim().toLowerCase()}`;

export type ApplyContext = {
  backend: LocalKnowledgeBackend;
  repo: string;
  batch: Batch;
  notes: NoteView[];
  provenance: { agent: string; model: string };
};

/**
 * Apply validated ops to the personal store. Each cited message is recorded in
 * the evidence ledger by us (sessionId = sessions.db session, excerpt = message
 * text), so digests are collector-computed. A failing op is counted and skipped;
 * it never aborts the batch. Expected outcomes (deny-list, duplicates, notes
 * changed since the prompt) are counted separately from real failures.
 */
export async function applyOps(ctx: ApplyContext, ops: DreamOp[]): Promise<ApplyResult> {
  const result: ApplyResult = {
    counts: emptyCounts(),
    createdByIdx: new Map(),
    live: new Map(),
    errors: [],
  };
  const messages = new Map(ctx.batch.messages.map((m) => [m.alias, m]));
  const notes = new Map(ctx.notes.map((n) => [n.alias, n]));
  const eventIds = new Map<string, string>();

  const evidenceFor = (aliases: string[]) => {
    const cited = aliases.map((alias) => messages.get(alias)!);
    for (const m of cited) {
      if (eventIds.has(m.alias)) continue;
      const event = ctx.backend.ledger.record({
        adapter: "dream",
        sessionId: m.sessionId,
        eventType: "transcript_message",
        repositoryId: ctx.repo,
        sourceRef: m.id,
        excerpt: clipExcerpt(m.text),
      });
      eventIds.set(m.alias, event.id);
    }
    // The store resolves evidence refs for one session; the primary session's
    // events are linked, every cited message is listed in provenance.
    const primary: BatchMessage = cited[0]!;
    const linked = cited.filter((m) => m.sessionId === primary.sessionId);
    const refs = linked.map((m) => eventIds.get(m.alias)!);
    const sourceDigest = ctx.backend.ledger.resolve([refs[0]!], primary.sessionId)[0]!.digest;
    return {
      sessionId: primary.sessionId,
      refs,
      sourceDigest,
      sourceRef: `dream:${primary.id}`,
      provenance: {
        source: "dream",
        agent: ctx.provenance.agent,
        model: ctx.provenance.model,
        messages: cited.map((m) => ({ sessionId: m.sessionId, messageId: m.id })),
      },
    };
  };

  // Live notes by id and by (kind, title); updated as ops apply so later ops
  // in the same batch see earlier ones.
  type Tracked = { id: string; kind: string; title: string; content: string; revision: number };
  const byId = new Map<string, Tracked>(ctx.notes.map((n) => [n.id, { ...n }]));
  const byTitle = new Map<string, Tracked>(
    [...byId.values()].map((n) => [titleKey(n.kind, n.title), n]),
  );
  const cwdBySession = new Map(ctx.batch.sessions.map((s) => [s.id, s.cwd]));
  /** Anchor a fix to the files its cited edit tool calls changed, as they are now. */
  const anchorsFor = (aliases: string[]): CodeAnchor[] => {
    const out: CodeAnchor[] = [];
    for (const alias of aliases) {
      const m = messages.get(alias)!;
      const paths = editedPaths(m);
      if (paths.length === 0) continue;
      // Anchors are limited to the session's checkout, so no cwd means none.
      const base = cwdBySession.get(m.sessionId);
      if (!base) continue;
      for (const anchor of anchorFiles(paths, base)) {
        if (!out.some((a) => a.repo === anchor.repo && a.path === anchor.path)) out.push(anchor);
      }
    }
    return out.slice(0, MAX_CODE_ANCHORS);
  };

  const reanchor = (id: string, op: Extract<DreamOp, { op: "remember" }>) => {
    const anchors = op.kind === "fix" ? anchorsFor(op.evidence) : [];
    if (anchors.length > 0) ctx.backend.setCodeAnchors(id, anchors);
  };

  const conflict = (op: DreamOp, why: string) => {
    result.counts.conflicts += 1;
    result.errors.push(`conflict: ${op.op} op ${op.idx}: ${why}`);
  };

  const revise = async (note: Tracked, content: string, reason: string, evidence: string[]) => {
    const ev = evidenceFor(evidence);
    const anchors = note.kind === "fix" ? anchorsFor(evidence) : [];
    const revised = await ctx.backend.revise({
      id: note.id,
      expectedRevision: note.revision,
      kind: note.kind as "fix" | "fact" | "decision",
      title: note.title,
      content,
      sourceDigest: ev.sourceDigest,
      sourceRef: ev.sourceRef,
      evidenceRefs: ev.refs,
      sessionId: ev.sessionId,
      provenance: { ...ev.provenance, reason },
      // No cited edits: keep the anchors the note already has.
      codeAnchors: anchors.length > 0 ? anchors : undefined,
    });
    note.revision = revised.revision;
    note.content = content.slice(0, NOTE_CONTENT_CHARS);
  };

  for (const op of ops) {
    try {
      if (op.op === "remember") {
        if (violatesDenyList(op.title) || violatesDenyList(op.content)) {
          result.counts.denied += 1;
          continue;
        }
        const live = byTitle.get(titleKey(op.kind, op.title));
        if (live) {
          // Same title as a live note: identical content is a duplicate, new content revises it.
          result.createdByIdx.set(op.idx, live.id);
          if (op.content.slice(0, NOTE_CONTENT_CHARS) === live.content) {
            // The same fix applied again re-anchors it to the code as it is now,
            // but only when the whole body is known to match (live.content is clipped).
            if (op.content.length < NOTE_CONTENT_CHARS) reanchor(live.id, op);
            result.counts.duplicates += 1;
          } else {
            await revise(live, op.content, "remembered again with new content", op.evidence);
            result.counts.revised += 1;
          }
          continue;
        }
        const ev = evidenceFor(op.evidence);
        const stored = await ctx.backend.remember({
          originId: originIdFor(ctx.backend, ctx.repo, op.kind, op.title),
          kind: op.kind,
          title: op.title,
          content: op.content,
          scope: "repository",
          repositoryId: ctx.repo,
          sourceDigest: ev.sourceDigest,
          sourceRef: ev.sourceRef,
          evidenceRefs: ev.refs,
          sessionId: ev.sessionId,
          provenance: ev.provenance,
          codeAnchors: op.kind === "fix" ? anchorsFor(op.evidence) : undefined,
        });
        result.createdByIdx.set(op.idx, stored.id);
        // A reused origin is an existing note outside the prompt; track its stored
        // body, so later ops in this batch compare against what is really there.
        const storedContent = stored.reused
          ? (await ctx.backend.get(stored.id, false)).content
          : op.content;
        const tracked = {
          id: stored.id,
          kind: op.kind,
          title: op.title,
          content: (typeof storedContent === "string"
            ? storedContent
            : JSON.stringify(storedContent)
          ).slice(0, NOTE_CONTENT_CHARS),
          revision: stored.revision,
        };
        byId.set(tracked.id, tracked);
        byTitle.set(titleKey(op.kind, op.title), tracked);
        if (stored.reused) {
          // Re-anchor only if the stored body matches this fix exactly.
          if (storedContent === op.content) reanchor(stored.id, op);
          result.counts.duplicates += 1;
        } else result.counts.remembered += 1;
      } else {
        const note = byId.get(notes.get(op.id)!.id);
        if (!note) {
          conflict(op, "note was already retracted in this batch");
          continue;
        }
        if (op.op === "revise") {
          if (violatesDenyList(op.content) || violatesDenyList(op.reason)) {
            result.counts.denied += 1;
            continue;
          }
          await revise(note, op.content, op.reason, op.evidence);
          result.counts.revised += 1;
        } else {
          await ctx.backend.retract(note.id);
          byId.delete(note.id);
          byTitle.delete(titleKey(note.kind, note.title));
          result.counts.retracted += 1;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A note edited or removed since the prompt was built is expected, not a failure.
      if (op.op !== "remember" && STALE.test(message)) conflict(op, message);
      else {
        result.counts.failed += 1;
        result.errors.push(`failed: ${op.op} op ${op.idx}: ${message}`);
      }
    }
  }
  for (const note of byId.values())
    result.live.set(note.id, { kind: note.kind, title: note.title });
  return result;
}
