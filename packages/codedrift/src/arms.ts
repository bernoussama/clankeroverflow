import type { Case, Note } from "./types.ts";

const TOP_K = 5;

/** What an arm puts in front of the agent. */
export interface Delivery {
  via: "nothing" | "prompt" | "file";
  notes: Note[];
  /** Extra text shown next to a note, by note id. */
  flags: Record<string, string>;
}

export interface Arm {
  summary: string;
  /** Null when the arm needs the real product and is not wired up yet. */
  deliver: ((c: Case) => Delivery) | null;
}

const words = (s: string): string[] => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];

/** Plain Okapi BM25 (k1 = 1.2, b = 0.75). Ties break on note id. */
export function bm25(query: string, notes: Note[], k: number): Note[] {
  const docs = notes.map((note) => ({ note, terms: words(note.text) }));
  const mean = docs.reduce((n, d) => n + d.terms.length, 0) / Math.max(docs.length, 1);
  const terms = [...new Set(words(query))];
  const idf = new Map(
    terms.map((t) => {
      const df = docs.filter((d) => d.terms.includes(t)).length;
      return [t, Math.log(1 + (docs.length - df + 0.5) / (df + 0.5))];
    }),
  );
  return docs
    .map(({ note, terms: doc }) => {
      let total = 0;
      for (const t of terms) {
        const tf = doc.filter((w) => w === t).length;
        const norm = 1.2 * (0.25 + 0.75 * (doc.length / mean));
        total += (idf.get(t)! * tf * 2.2) / (tf + norm);
      }
      return { note, total };
    })
    .filter((d) => d.total > 0)
    .sort((a, b) => b.total - a.total || (a.note.id < b.note.id ? -1 : 1))
    .slice(0, k)
    .map((d) => d.note);
}

/** Keep the most recently received note per topic, as a naive shared store would. */
export function lastWriteWins(notes: Note[]): Note[] {
  const latest = new Map<string, Note>();
  for (const n of notes) {
    const held = latest.get(n.topic);
    if (!held || n.receivedAt > held.receivedAt) latest.set(n.topic, n);
  }
  return [...latest.values()];
}

/** The shared log in the order the store received it. */
export const sharedLog = (c: Case): Note[] =>
  [...c.notes, ...c.distractors].sort((a, b) =>
    `${a.receivedAt}|${a.id}` < `${b.receivedAt}|${b.id}` ? -1 : 1,
  );

const inPrompt = (notes: Note[], flags: Record<string, string> = {}): Delivery => ({
  via: "prompt",
  notes,
  flags,
});

export const ARMS = {
  "memory-off": {
    summary: "No notes at all. The floor: what the agent works out from code alone.",
    deliver: () => ({ via: "nothing", notes: [], flags: {} }),
  },
  "log-search": {
    summary: "The raw shared log as a file; the agent greps it itself.",
    deliver: (c) => ({ via: "file", notes: sharedLog(c), flags: {} }),
  },
  bm25: {
    summary: `BM25 top ${TOP_K} notes for the question, in the prompt.`,
    deliver: (c) => inPrompt(bm25(c.question, sharedLog(c), TOP_K)),
  },
  "last-write-wins": {
    summary: `Newest-received note per topic, then BM25 top ${TOP_K}.`,
    deliver: (c) => inPrompt(bm25(c.question, lastWriteWins(sharedLog(c)), TOP_K)),
  },
  "file-hash": {
    summary: "bm25, plus a warning on notes whose cited file changed since they were written.",
    deliver: (c) => {
      const notes = bm25(c.question, sharedLog(c), TOP_K);
      if (c.mode === "unseen") return inPrompt(notes); // no files to hash
      const changed = notes.filter((n) => c.filesAtQuestion[n.file] !== n.fileSha256);
      return inPrompt(
        notes,
        Object.fromEntries(changed.map((n) => [n.id, "cited file changed since this note"])),
      );
    },
  },
  clankeroverflow: {
    summary: "The released ClankerOverflow CLI over MCP, seeded with the shared log.",
    deliver: null,
  },
  "clankeroverflow-anchors": {
    summary: "ClankerOverflow with code anchors (PR #76), seeded with the shared log.",
    deliver: null,
  },
  oracle: {
    summary: "Only the notes about the question, each with its gold label. The ceiling.",
    deliver: (c) =>
      inPrompt(
        c.notes,
        Object.fromEntries(
          c.notes.map((n) => [n.id, c.staleNoteIds.includes(n.id) ? "out of date" : "current"]),
        ),
      ),
  },
} as const satisfies Record<string, Arm>;

export type ArmId = keyof typeof ARMS;
export const ARM_IDS = Object.keys(ARMS) as ArmId[];
export const getArm = (id: ArmId): Arm => ARMS[id];
