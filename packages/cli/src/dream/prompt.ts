import type { NoteView } from "./notes";
import type { Batch, BatchMessage } from "./state";

const PURPOSE = `You maintain a repository's long-term memory for a coding-agent user. Memory exists to help FUTURE sessions in this repo avoid re-investigating things. Worth remembering:
- rules and conventions that were validated (by a passing test, a confirmed result, or the user stating them)
- decisions and the reason behind them
- fixes together with their root cause
- traps: things that looked right but were not, commands or paths that fail and why

Usually not worth remembering: volatile state that is cheap to re-observe (current branch, which files exist, test counts, what was just edited), play-by-play of the session, and anything speculative or unconfirmed. When nothing in the transcript is worth keeping, return no ops. Prefer revising or retracting an existing note over adding a near-duplicate.

You have no tools. Do not run commands or read files; use only the material below.`;

const OUTPUT = `Respond with one JSON object: {"ops": [...], "index": [...]}.

ops: each is {"op", "id", "kind", "title", "content", "reason", "evidence"}; set unused fields to null.
- remember: kind (fix|fact|decision), title (short), content, evidence. Content must be self-contained: a future reader sees only the note, not the transcript. Name files, commands and error messages explicitly.
- revise: id (existing note, e.g. "n2"), content (the full new body), reason, evidence.
- retract: id, reason, evidence. Use when the transcript shows an existing note is wrong or obsolete.
- evidence: message ids from the transcript (e.g. ["m3","m17"]) that support the op. Required and non-empty. Cite only ids that appear below.
- Never include secrets, tokens, passwords, emails, or personal data.

index: at most 40 entries {"text", "noteRef"} forming the one-line summary list injected at the start of every future session in this repo. This replaces the previous index, so cover the most useful notes after your ops, existing and new. text is one self-contained sentence (a fact or rule). noteRef is an existing note id (e.g. "n2") or "op<k>" where k is the 0-based position of a remember op in your ops array. Keep it small: a wrong line here reaches every session.`;

/** Render one message on a single header line, then its text. */
export function formatMessage(m: BatchMessage) {
  const who = m.kind === "tool_call" ? `tool ${m.toolName ?? ""}`.trim() : m.role;
  return `[${m.alias}] ${who}: ${m.text.replace(/\n{3,}/g, "\n\n")}`;
}

/** Messages grouped by session (sessions oldest first), each in ingest order. */
export function formatTranscript(batch: Batch) {
  return batch.sessions
    .map((session, i) => {
      const head = [
        `Session ${i + 1}`,
        session.title ? `"${session.title.replace(/\s+/g, " ").slice(0, 120)}"` : null,
        session.branch ? `branch ${session.branch}` : null,
        session.startedAt ? session.startedAt.slice(0, 10) : null,
      ]
        .filter(Boolean)
        .join(" | ");
      const lines = batch.messages.filter((m) => m.sessionId === session.id).map(formatMessage);
      return `## ${head}\n${lines.join("\n")}`;
    })
    .join("\n\n");
}

function formatNotes(notes: NoteView[]) {
  if (notes.length === 0) return "(none yet)";
  return notes
    .map((n) => `[${n.alias}] ${n.kind}: ${n.title}\n${n.content}`)
    .join("\n\n");
}

export function buildPrompt(input: { repoName: string; notes: NoteView[]; batch: Batch }) {
  return [
    PURPOSE,
    OUTPUT,
    `# Existing notes for ${input.repoName}\n${formatNotes(input.notes)}`,
    `# New transcript messages\n${formatTranscript(input.batch)}`,
  ].join("\n\n");
}
