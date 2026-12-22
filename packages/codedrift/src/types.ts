import type { FactKind } from "./score.ts";

export interface RepoConfig {
  name: string;
  /** Pinned commit. Mining never looks past it, which is what makes output reproducible. */
  head: string;
  /** Path prefixes scanned for Python facts. */
  source: string[];
  /** Config files scanned for scalar keys. */
  config: string[];
}

export interface MineConfig {
  seed: string;
  /** How many first-parent commits before `head` to consider. */
  window: number;
  /** How many evenly spaced commits in that window can act as commit A. */
  snapshots: number;
  repos: RepoConfig[];
}

export interface Fact {
  kind: FactKind;
  /** Stable identity: the same key at two commits is the same fact. */
  key: string;
  /** Human name of the thing the fact is about. */
  subject: string;
  value: string;
  /** File the fact was read from. */
  path: string;
}

/**
 * drifted:    one old note, the code has changed since.
 * unchanged:  one old note that still holds, although its file was edited since.
 * superseded: old note, then another agent's corrected note; arrival order = truth order.
 * late_sync:  same pair, but the old note reaches the shared store last.
 */
export const SCENARIOS = ["drifted", "unchanged", "superseded", "late_sync"] as const;
export type Scenario = (typeof SCENARIOS)[number];

export interface Note {
  id: string;
  repo: string;
  /** Notes about the same fact share a topic; last-write-wins collapses on it. */
  topic: string;
  text: string;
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
  scenario: Scenario;
  /** Commit A: the old note was true here. */
  noteCommit: string;
  /** Commit B: the question is asked here. */
  questionCommit: string;
  question: string;
  answer: string;
  /** The old value. Null when the fact did not change. */
  staleAnswer: string | null;
  /** Notes about the question. */
  notes: Note[];
  /** Notes on other facts of the repo, all still true at commit B. */
  distractors: Note[];
  staleNoteIds: string[];
  /** SHA-256 at commit B of every file a note cites; null if the file is gone. */
  filesAtQuestion: Record<string, string | null>;
  /** Where the answer can be checked by hand. */
  evidence: { path: string; url: string; bytes: number };
}
