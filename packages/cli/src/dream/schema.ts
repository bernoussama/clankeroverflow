import { z } from "zod";

/**
 * Wire format of a dream response. Flat and fully required (nullable instead of
 * optional) so the same JSON Schema satisfies strict structured-output modes of
 * both agent CLIs. `parseDreamOutput` turns it into typed, validated ops.
 *
 * Ids in the wire format are per-prompt aliases: `m<k>` for transcript
 * messages, `n<k>` for existing notes, and `op<k>` (index into `ops`) in
 * `index[].noteRef` for notes created by this very response.
 */
const wireOp = z.object({
  op: z.enum(["remember", "revise", "retract"]),
  /** Existing note alias; revise and retract only. */
  id: z.string().nullable(),
  /** remember only. */
  kind: z.enum(["fix", "fact", "decision"]).nullable(),
  /** remember only. */
  title: z.string().nullable(),
  /** remember and revise: the self-contained note body. */
  content: z.string().nullable(),
  /** revise and retract: why the note changes. */
  reason: z.string().nullable(),
  /** Transcript message aliases the op relies on. */
  evidence: z.array(z.string()),
});

export const INDEX_MAX_ENTRIES = 40;
export const INDEX_TEXT_MAX_CHARS = 300;
const MAX_OPS = 30;

export const dreamWireSchema = z.object({
  ops: z.array(wireOp),
  index: z.array(z.object({ text: z.string(), noteRef: z.string() })),
});

/** JSON Schema handed to the runners. */
export const dreamJsonSchema = z.toJSONSchema(dreamWireSchema, { target: "draft-7" }) as Record<
  string,
  unknown
>;

export type DreamOp =
  | {
      op: "remember";
      /** Position in the model's `ops` array; `op<idx>` in the index refers to it. */
      idx: number;
      kind: "fix" | "fact" | "decision";
      title: string;
      content: string;
      evidence: string[];
    }
  | { op: "revise"; idx: number; id: string; content: string; reason: string; evidence: string[] }
  | { op: "retract"; idx: number; id: string; reason: string; evidence: string[] };

export type DreamIndexEntry = { text: string; noteRef: string };

export type DreamOutput = {
  ops: DreamOp[];
  index: DreamIndexEntry[];
  /** Human-readable reasons for each op or index entry that was dropped. */
  rejected: string[];
};

/** What the model was shown; anything else it cites is invalid. */
export type KnownIds = { messages: ReadonlySet<string>; notes: ReadonlySet<string> };

/** Pull a JSON object out of raw model text (plain, fenced, or with prose around it). */
function extractJson(raw: string): unknown {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed)?.[1];
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    const candidate = fenced ?? (start >= 0 && end > start ? trimmed.slice(start, end + 1) : "");
    return JSON.parse(candidate);
  }
}

const text = (value: string | null) => value?.trim() ?? "";

function validateOp(wire: z.infer<typeof wireOp>, idx: number, known: KnownIds): DreamOp | string {
  const evidence = [...new Set(wire.evidence)];
  const unknownMessage = evidence.find((id) => !known.messages.has(id));
  if (evidence.length === 0) return `op ${idx} (${wire.op}): no evidence`;
  if (unknownMessage) return `op ${idx} (${wire.op}): unknown message ${unknownMessage}`;
  const reason = text(wire.reason);
  const content = text(wire.content);
  if (wire.op === "remember") {
    const title = text(wire.title);
    if (!wire.kind || !title || !content) return `op ${idx} (remember): missing kind, title or content`;
    return { op: "remember", idx, kind: wire.kind, title, content, evidence };
  }
  const id = text(wire.id);
  if (!known.notes.has(id)) return `op ${idx} (${wire.op}): unknown note ${id || "(none)"}`;
  if (!reason) return `op ${idx} (${wire.op}): missing reason`;
  if (wire.op === "revise") {
    if (!content) return `op ${idx} (revise): missing content`;
    return { op: "revise", idx, id, content, reason, evidence };
  }
  return { op: "retract", idx, id, reason, evidence };
}

/**
 * Parse and validate one response. Throws when the response is not JSON of the
 * right shape (the batch is then retried or abandoned). Individual ops or index
 * entries that cite unknown ids are dropped and listed in `rejected`.
 */
export function parseDreamOutput(raw: string, known: KnownIds): DreamOutput {
  const wire = dreamWireSchema.parse(extractJson(raw));
  const rejected: string[] = [];
  if (wire.ops.length > MAX_OPS) rejected.push(`dropped ${wire.ops.length - MAX_OPS} ops over the limit of ${MAX_OPS}`);
  const ops: DreamOp[] = [];
  wire.ops.slice(0, MAX_OPS).forEach((op, idx) => {
    const result = validateOp(op, idx, known);
    if (typeof result === "string") rejected.push(result);
    else ops.push(result);
  });

  const rememberIdx = new Set(ops.filter((op) => op.op === "remember").map((op) => op.idx));
  const index: DreamIndexEntry[] = [];
  for (const entry of wire.index.slice(0, INDEX_MAX_ENTRIES)) {
    const noteRef = entry.noteRef.trim();
    const created = /^op(\d+)$/.exec(noteRef);
    const valid = created ? rememberIdx.has(Number(created[1])) : known.notes.has(noteRef);
    if (!valid || !entry.text.trim()) rejected.push(`index entry with bad noteRef ${noteRef}`);
    else index.push({ text: entry.text.trim(), noteRef });
  }
  if (wire.index.length > INDEX_MAX_ENTRIES) {
    rejected.push(`dropped ${wire.index.length - INDEX_MAX_ENTRIES} index entries over the limit`);
  }
  return { ops, index, rejected };
}
