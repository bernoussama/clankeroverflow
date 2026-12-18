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

/**
 * The response envelope as parsed: only `ops` must be an array. Each op and
 * index entry is checked on its own below, so one malformed op costs that op,
 * not the batch's other, valid ops.
 */
const envelope = z.object({
  ops: z.array(z.unknown()),
  index: z.array(z.unknown()).optional(),
});

/** Parsing an op tolerates omitted fields (read as null); the wire schema still asks for all of them. */
const parsedOp = wireOp.extend({
  id: wireOp.shape.id.optional().transform((v) => v ?? null),
  kind: wireOp.shape.kind.optional().transform((v) => v ?? null),
  title: wireOp.shape.title.optional().transform((v) => v ?? null),
  content: wireOp.shape.content.optional().transform((v) => v ?? null),
  reason: wireOp.shape.reason.optional().transform((v) => v ?? null),
});

/** One line per zod issue, e.g. `kind: Invalid option...`; capped so a reject reason stays short. */
const issues = (error: z.ZodError) =>
  error.issues
    .slice(0, 3)
    .map((i) => `${i.path.join(".") || "op"}: ${i.message}`)
    .join("; ");

const text = (value: string | null) => value?.trim() ?? "";

function validateOp(
  wire: z.output<typeof parsedOp>,
  idx: number,
  known: KnownIds,
): DreamOp | string {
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
 * Parse and validate one response. Throws only when the reply is not a JSON
 * object with an `ops` array (the batch is then retried or abandoned). Each
 * malformed op or index entry, or one citing unknown ids, is dropped and listed
 * in `rejected`; the rest of the response still applies.
 */
export function parseDreamOutput(raw: string, known: KnownIds): DreamOutput {
  const wire = envelope.parse(extractJson(raw));
  const rejected: string[] = [];
  if (wire.ops.length > MAX_OPS)
    rejected.push(`dropped ${wire.ops.length - MAX_OPS} ops over the limit of ${MAX_OPS}`);
  const ops: DreamOp[] = [];
  wire.ops.slice(0, MAX_OPS).forEach((value, idx) => {
    const parsed = parsedOp.safeParse(value);
    const result = parsed.success
      ? validateOp(parsed.data, idx, known)
      : `op ${idx}: malformed (${issues(parsed.error)})`;
    if (typeof result === "string") rejected.push(result);
    else ops.push(result);
  });

  const rememberIdx = new Set(ops.filter((op) => op.op === "remember").map((op) => op.idx));
  // "op<k>" naming a revise means the note it revised.
  const revisedIdx = new Map(
    ops.flatMap((op) => (op.op === "revise" ? [[op.idx, op.id] as const] : [])),
  );
  const index: string[] = [];
  if (!wire.index) rejected.push("no index in response");
  const entries = wire.index ?? [];
  for (const entry of entries.slice(0, INDEX_MAX_ENTRIES)) {
    if (typeof entry !== "string") {
      rejected.push("index entry that is not a string");
      continue;
    }
    const ref = entry.trim();
    const opRef = /^op(\d+)$/.exec(ref);
    const noteRef = (opRef && revisedIdx.get(Number(opRef[1]))) || ref;
    const created = /^op(\d+)$/.exec(noteRef);
    const valid = created ? rememberIdx.has(Number(created[1])) : known.notes.has(noteRef);
    if (!valid) rejected.push(`index entry with bad noteRef ${noteRef}`);
    else if (!index.includes(noteRef)) index.push(noteRef);
  }
  if (entries.length > INDEX_MAX_ENTRIES) {
    rejected.push(`dropped ${entries.length - INDEX_MAX_ENTRIES} index entries over the limit`);
  }
  return { ops, index, rejected };
}
