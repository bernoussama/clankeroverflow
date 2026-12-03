import { createHash } from "node:crypto";

import { EXCERPT_MAX_BYTES } from "@clankeroverflow/memory-core";

import { violatesDenyList, type LocalKnowledgeBackend } from "../mcp/knowledge";
import type { NoteView } from "./notes";
import type { DreamOp } from "./schema";
import type { Batch, BatchMessage } from "./state";

export type ApplyCounts = {
  remembered: number;
  revised: number;
  retracted: number;
  /** remember matched an existing dream note with the same kind and title. */
  duplicates: number;
  /** Skipped by the knowledge deny-list. */
  denied: number;
  failed: number;
};

export type ApplyResult = {
  counts: ApplyCounts;
  /** Note id behind each applied remember op, by op idx (for index `op<k>` refs). */
  createdByIdx: Map<number, string>;
  /** Note ids retracted by this batch. */
  retractedIds: Set<string>;
  errors: string[];
};

export const emptyCounts = (): ApplyCounts => ({
  remembered: 0,
  revised: 0,
  retracted: 0,
  duplicates: 0,
  denied: 0,
  failed: 0,
});

/** Clip to the ledger's excerpt limit on a character boundary so it is never flagged truncated. */
function clipExcerpt(text: string) {
  let out = text;
  while (Buffer.byteLength(out) > EXCERPT_MAX_BYTES) out = out.slice(0, Math.floor(out.length * 0.9));
  return out;
}

/** Stable per (repo, kind, title) so a replay after a crash reuses the note instead of duplicating it. */
function originIdFor(repo: string, kind: string, title: string) {
  return `dream:${createHash("sha256").update(`${repo}\0${kind}\0${title.toLowerCase()}`).digest("hex").slice(0, 32)}`;
}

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
 * it never aborts the batch.
 */
export async function applyOps(ctx: ApplyContext, ops: DreamOp[]): Promise<ApplyResult> {
  const result: ApplyResult = {
    counts: emptyCounts(),
    createdByIdx: new Map(),
    retractedIds: new Set(),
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

  for (const op of ops) {
    try {
      if (op.op === "remember") {
        if (violatesDenyList(op.title) || violatesDenyList(op.content)) {
          result.counts.denied += 1;
          continue;
        }
        const ev = evidenceFor(op.evidence);
        const stored = await ctx.backend.remember({
          originId: originIdFor(ctx.repo, op.kind, op.title),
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
        });
        result.createdByIdx.set(op.idx, stored.id);
        if (stored.reused) result.counts.duplicates += 1;
        else result.counts.remembered += 1;
      } else if (op.op === "revise") {
        const note = notes.get(op.id)!;
        if (violatesDenyList(op.content)) {
          result.counts.denied += 1;
          continue;
        }
        const ev = evidenceFor(op.evidence);
        await ctx.backend.revise({
          id: note.id,
          expectedRevision: note.revision,
          kind: note.kind as "fix" | "fact" | "decision",
          title: note.title,
          content: op.content,
          sourceDigest: ev.sourceDigest,
          sourceRef: ev.sourceRef,
          evidenceRefs: ev.refs,
          sessionId: ev.sessionId,
          provenance: { ...ev.provenance, reason: op.reason },
        });
        result.counts.revised += 1;
      } else {
        const note = notes.get(op.id)!;
        await ctx.backend.retract(note.id);
        result.retractedIds.add(note.id);
        result.counts.retracted += 1;
      }
    } catch (error) {
      result.counts.failed += 1;
      result.errors.push(`${op.op}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return result;
}

