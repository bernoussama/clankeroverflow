import type { Fact } from "./extract.ts";
import type { FactKind } from "./score.ts";

export interface RepoConfig {
  name: string;
  /** Pinned commit. Mining never looks past it, which is what makes output reproducible. */
  head: string;
}

export interface MineConfig {
  seed: string;
  /** How many first-parent commits, ending at `head`, to read. */
  window: number;
  repos: RepoConfig[];
}

/** A fact and every value it had: `spans` are half-open ranges of commit indexes. */
export interface Track {
  fact: Omit<Fact, "value">;
  spans: Span[];
}
export interface Span {
  from: number;
  to: number;
  value: string;
}

/** Everything the miner needs to know about one repo's history. */
export interface Scan {
  commits: { sha: string; date: string }[];
  tracks: Track[];
  /** path -> [commit index, blob id or null] at every change. */
  files: Record<string, [number, string | null][]>;
}

/**
 * current: the checkout is there and the question is about it. Code alone settles it.
 * past:    the checkout is there but the question is about an earlier commit.
 * unseen:  no checkout. Only the notes can settle it.
 */
export type Mode = "current" | "past" | "unseen";

/**
 * drifted:    one old note, the code has changed since.
 * unchanged:  one old note that still holds, although its file was edited since.
 * superseded: old note, then another agent's corrected note; arrival order = truth order.
 * late_sync:  same pair, but the old note reaches the shared store last.
 * reverted:   same pair, then the code went back: the older note is right again.
 */
export type Scenario = "drifted" | "unchanged" | "superseded" | "late_sync" | "reverted";

/**
 * Every fair combination, ordered so that neighbours differ. Left out: `drifted` without a
 * checkout (nothing could reveal the change), and `reverted` outside `current` (same reason,
 * and too few reverts exist to spend them on `past`).
 */
export const SITUATIONS = [
  { mode: "current", scenario: "drifted" },
  { mode: "past", scenario: "superseded" },
  { mode: "unseen", scenario: "late_sync" },
  { mode: "current", scenario: "unchanged" },
  { mode: "past", scenario: "drifted" },
  { mode: "unseen", scenario: "superseded" },
  { mode: "current", scenario: "late_sync" },
  { mode: "past", scenario: "unchanged" },
  { mode: "unseen", scenario: "unchanged" },
  { mode: "current", scenario: "reverted" },
  { mode: "past", scenario: "late_sync" },
  { mode: "current", scenario: "superseded" },
] as const satisfies { mode: Mode; scenario: Scenario }[];

export interface Note {
  id: string;
  repo: string;
  /** Notes about the same fact share a topic; last-write-wins collapses on it. */
  topic: string;
  text: string;
  /** The value the text states. Never shown to the agent as a field. */
  value: string;
  agent: string;
  machine: string;
  commit: string;
  writtenAt: string;
  /** When the shared store got the note. Later than writtenAt for offline machines. */
  receivedAt: string;
  file: string;
  fileSha256: string;
}

export interface Case {
  id: string;
  repo: string;
  kind: FactKind;
  mode: Mode;
  scenario: Scenario;
  /** The checkout, and the commit that decides which notes are stale. */
  questionCommit: string;
  /** Its date, to split results at a model's training cutoff. */
  questionDate: string;
  /** The commit the question is about: earlier than `questionCommit` for `past`. */
  askedCommit: string;
  /** The exact commit that made the wrong version wrong. Null when nothing changed. */
  changeCommit: string | null;
  question: string;
  answer: string;
  /** The value a misled agent gives. Null when the fact never changed. */
  wrongVersion: string | null;
  /** The value at `questionCommit`. */
  current: string;
  /** Notes about the question. */
  notes: Note[];
  /** Notes on other facts of the repo, all still true at `questionCommit`. */
  distractors: Note[];
  staleNoteIds: string[];
  /** SHA-256 at `questionCommit` of every file a note cites; null if the file is gone. */
  filesAtQuestion: Record<string, string | null>;
  /** Where the current value can be checked by hand. */
  evidence: { path: string; url: string; bytes: number };
}
