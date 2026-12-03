import { z } from "zod";

/**
 * Wire format of a dream response. Flat and fully required (nullable instead of
 * optional) so the same JSON Schema satisfies strict structured-output modes of
 * both agent CLIs. `parseDreamOutput` turns it into typed, validated ops.
 *
 * Ids in the wire format are per-prompt aliases: `m<k>` for transcript
 * messages, `n<k>` for existing notes, and `op<k>` (index into `ops`) in
 * `index` for notes created by this very response. The index is a list of
 * note refs only: our code renders each line from the note's kind and title,
 * so no model-written text reaches injected context.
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
/** Message kind a remember/revise op must cite at least once (user or assistant prose). */
const TEXT_KIND = "text";
const MAX_OPS = 30;

export const dreamWireSchema = z.object({
  ops: z.array(wireOp),
  /** Note refs (`n<k>` or `op<k>`), most useful first. */
  index: z.array(z.string()),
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

export type DreamOutput = {
  ops: DreamOp[];
  /** Validated note refs in the model's order. */
  index: string[];
  /** Human-readable reasons for each op or index entry that was dropped. */
  rejected: string[];
};

/** What the model was shown (message alias -> message kind); anything else it cites is invalid. */
export type KnownIds = { messages: ReadonlyMap<string, string>; notes: ReadonlySet<string> };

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
  // Tool inputs and outputs alone cannot justify a note; a user or assistant message must.
  if (wire.op !== "retract" && !evidence.some((id) => known.messages.get(id) === TEXT_KIND)) {
    return `op ${idx} (${wire.op}): evidence cites no user or assistant text message`;
  }
  const reason = text(wire.reason);
  const content = text(wire.content);
  if (wire.op === "remember") {
    const title = text(wire.title);
    if (!wire.kind || !title || !content)
      return `op ${idx} (remember): missing kind, title or content`;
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
  if (wire.ops.length > MAX_OPS)
    rejected.push(`dropped ${wire.ops.length - MAX_OPS} ops over the limit of ${MAX_OPS}`);
  const ops: DreamOp[] = [];
  wire.ops.slice(0, MAX_OPS).forEach((op, idx) => {
    const result = validateOp(op, idx, known);
    if (typeof result === "string") rejected.push(result);
    else ops.push(result);
  });

  const rememberIdx = new Set(ops.filter((op) => op.op === "remember").map((op) => op.idx));
  const index: string[] = [];
  for (const entry of wire.index.slice(0, INDEX_MAX_ENTRIES)) {
    const noteRef = entry.trim();
    const created = /^op(\d+)$/.exec(noteRef);
    const valid = created ? rememberIdx.has(Number(created[1])) : known.notes.has(noteRef);
    if (!valid) rejected.push(`index entry with bad noteRef ${noteRef}`);
    else if (!index.includes(noteRef)) index.push(noteRef);
  }
  if (wire.index.length > INDEX_MAX_ENTRIES) {
    rejected.push(`dropped ${wire.index.length - INDEX_MAX_ENTRIES} index entries over the limit`);
  }
  return { ops, index, rejected };
}
