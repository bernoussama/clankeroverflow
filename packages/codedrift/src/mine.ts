import { createHash } from "node:crypto";
import { configFacts, locate, pythonFacts, topLevelNames } from "./extract.ts";
import type { Repo } from "./git.ts";
import { FACT_KINDS, normalize } from "./score.ts";
import type { FactKind } from "./score.ts";
import { SCENARIOS } from "./types.ts";
import type { Case, Fact, MineConfig, Note, RepoConfig, Scenario } from "./types.ts";

const DISTRACTORS = 8;
const DAY = 86_400_000;

export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** Stable pseudo-random order: depends only on the seed and each item's own identity. */
const shuffled = <T>(items: T[], seed: string, id: (item: T) => string): T[] =>
  items
    .map((item) => ({ item, rank: sha256(`${seed}|${id(item)}`) }))
    .sort((a, b) => (a.rank < b.rank ? -1 : 1))
    .map(({ item }) => item);

/** Differences the scorer would ignore, like quote style, are not changes. */
const sameValue = (a: Fact, b: Fact): boolean =>
  normalize(a.kind, a.value) === normalize(b.kind, b.value);

const factId = (f: Fact): string => `${f.kind}|${f.key}`;

interface Snapshot {
  tree: Map<string, string>;
  facts: Map<string, Fact>;
}

/** Reads facts at any commit of one repo, caching per blob and per commit. */
class History {
  readonly repo: Repo;
  readonly config: RepoConfig;
  private readonly perBlob = new Map<string, { facts: Fact[]; names: string[] }>();
  private readonly perCommit = new Map<string, Snapshot>();

  constructor(repo: Repo, config: RepoConfig) {
    this.repo = repo;
    this.config = config;
  }

  private wants(path: string): boolean {
    return (
      this.config.config.includes(path) ||
      (path.endsWith(".py") && this.config.source.some((prefix) => path.startsWith(prefix)))
    );
  }

  at(commit: string): Snapshot {
    const cached = this.perCommit.get(commit);
    if (cached) return cached;
    const tree = this.repo.tree(commit, (p) => this.wants(p));
    this.repo.load(tree.values());
    const facts: Fact[] = [];
    const names: [string, string[]][] = [];
    for (const [path, blob] of tree) {
      const id = `${path}|${blob}`;
      let parsed = this.perBlob.get(id);
      if (!parsed) {
        const src = this.repo.blob(blob);
        parsed = path.endsWith(".py")
          ? { facts: pythonFacts(path, src), names: topLevelNames(src) }
          : { facts: configFacts(path, src), names: [] };
        this.perBlob.set(id, parsed);
      }
      facts.push(...parsed.facts);
      names.push([path, parsed.names]);
    }
    facts.push(...locate(names));
    const snapshot = { tree, facts: new Map(facts.map((f) => [factId(f), f])) };
    this.perCommit.set(commit, snapshot);
    return snapshot;
  }
}

export interface Candidate {
  history: History;
  noteCommit: string;
  questionCommit: string;
  old: Fact;
  now: Fact;
}

const candidateId = (c: Candidate): string =>
  `${c.history.config.name}|${factId(c.old)}|${c.noteCommit}`;

/** Facts true at one snapshot, paired with the same fact at a later one. */
function* pairs(history: History, config: MineConfig): Generator<Candidate> {
  const commits = history.repo
    .lines(["rev-list", "--first-parent", `--max-count=${config.window}`, history.config.head])
    .reverse();
  const step = (commits.length - 1) / (config.snapshots - 1);
  const picks = Array.from({ length: config.snapshots }, (_, i) => commits[Math.round(i * step)]!);
  for (let i = 0; i + 1 < picks.length; i++) {
    const [noteCommit, questionCommit] = [picks[i]!, picks[i + 1]!];
    const later = history.at(questionCommit).facts;
    for (const [id, old] of history.at(noteCommit).facts) {
      const now = later.get(id);
      if (now) yield { history, noteCommit, questionCommit, old, now };
    }
  }
}

/** Narrow a changed pair to the exact commit that changed the fact. */
export function pinChange(c: Candidate): Candidate | null {
  const range = `${c.noteCommit}..${c.questionCommit}`;
  const touching = c.history.repo.lines([
    "rev-list",
    "--first-parent",
    "--reverse",
    range,
    "--",
    c.old.path,
  ]);
  for (const commit of touching) {
    const now = c.history.at(commit).facts.get(factId(c.old));
    if (!now) return null; // briefly gone or ambiguous: no clean "the fact changed here"
    if (!sameValue(now, c.old)) return { ...c, questionCommit: commit, now };
  }
  return null;
}

const fileChanged = (c: Candidate): boolean =>
  c.history.at(c.noteCommit).tree.get(c.old.path) !==
  c.history.at(c.questionCommit).tree.get(c.old.path);

function phrase(repo: string, fact: Fact): { question: string; note: (value: string) => string } {
  const lib = repo.split("/")[1]!;
  switch (fact.kind) {
    case "signature":
      return {
        question: `In ${lib}, which parameters does \`${fact.subject}\` in \`${fact.path}\` accept? Give the parameter names in order, separated by commas, without self/cls, annotations, defaults, or \`*\` and \`/\` markers.`,
        note: (v) =>
          `${lib}: \`${fact.subject}\` in \`${fact.path}\` takes these parameters: ${v}.`,
      };
    case "api_behaviour": {
      const [fn, param] = fact.subject.split("::") as [string, string?];
      if (!param) {
        return {
          question: `In ${lib}, what is the built-in value of \`${fn}\` in \`${fact.path}\`? Give the literal exactly as written.`,
          note: (v) => `${lib}: \`${fn}\` in \`${fact.path}\` is \`${v}\` out of the box.`,
        };
      }
      return {
        question: `In ${lib}, what does \`${param}\` default to when a caller of \`${fn}\` (\`${fact.path}\`) leaves it out? Give the default expression exactly as written in the signature.`,
        note: (v) =>
          `${lib}: if you call \`${fn}\` (\`${fact.path}\`) without \`${param}\`, it defaults to \`${v}\`.`,
      };
    }
    case "file_location":
      return {
        question: `In ${lib}, which file defines \`${fact.subject}\`? Give the path relative to the repository root.`,
        note: (v) => `${lib}: \`${fact.subject}\` is defined in \`${v}\`.`,
      };
    case "config_key":
      return {
        question: `In ${lib}, what is \`${fact.subject}\` set to in \`${fact.path}\`? Give only the value.`,
        note: (v) => `${lib}: \`${fact.subject}\` in \`${fact.path}\` is set to \`${v}\`.`,
      };
  }
}

function build(c: Candidate, scenario: Scenario, seed: string): Case {
  const { history, old, now } = c;
  const { repo, config } = history;
  const id = sha256(`${seed}|${candidateId(c)}|${scenario}`).slice(0, 8);
  const at = { a: repo.date(c.noteCommit).getTime(), b: repo.date(c.questionCommit).getTime() };
  const read = (commit: string, path: string): string | null => {
    const blob = history.at(commit).tree.get(path);
    return blob === undefined ? null : repo.blob(blob);
  };
  const note = (
    fact: Fact,
    commit: string,
    author: number,
    written: number,
    received: number,
  ): Note => ({
    // Opaque id: must not reveal which note is the old one.
    id: `n-${sha256(`${seed}|${id}|${factId(fact)}|${commit}`).slice(0, 8)}`,
    repo: config.name,
    topic: factId(fact),
    text: phrase(config.name, fact).note(fact.value),
    agent: `agent-${author}`,
    machine: `machine-${author}`,
    commit,
    writtenAt: new Date(written).toISOString(),
    receivedAt: new Date(received).toISOString(),
    file: fact.path,
    fileSha256: sha256(read(commit, fact.path)!),
  });

  const paired = scenario === "superseded" || scenario === "late_sync";
  const oldNote = note(
    old,
    c.noteCommit,
    1,
    at.a,
    scenario === "late_sync" ? at.b + 2 * DAY : at.a,
  );
  const notes = [oldNote];
  if (paired) notes.push(note(now, c.questionCommit, 2, at.b + DAY, at.b + DAY));

  const later = history.at(c.questionCommit).facts;
  const stillTrue = [...history.at(c.noteCommit).facts.values()].filter(
    (f) =>
      later.get(factId(f))?.value === f.value &&
      // Skip other facts about the same thing: they could give the answer away.
      f.subject.split("::")[0] !== old.subject.split("::")[0],
  );
  const distractors = shuffled(stillTrue, `${seed}|${id}`, factId)
    .slice(0, DISTRACTORS)
    .map((f, i) => note(f, c.noteCommit, (i % 3) + 1, at.a, at.a));

  const files = [...new Set([...notes, ...distractors].map((n) => n.file))].sort();
  const answerFile = read(c.questionCommit, now.path)!;
  return {
    id: `${config.name.split("/")[1]}-${old.kind.replace("_", "-")}-${scenario.replace("_", "-")}-${id}`,
    repo: config.name,
    kind: old.kind,
    scenario,
    noteCommit: c.noteCommit,
    questionCommit: c.questionCommit,
    question: phrase(config.name, now).question,
    answer: now.value,
    staleAnswer: scenario === "unchanged" ? null : old.value,
    notes,
    distractors,
    staleNoteIds: scenario === "unchanged" ? [] : [oldNote.id],
    filesAtQuestion: Object.fromEntries(
      files.map((f) => {
        const text = read(c.questionCommit, f);
        return [f, text === null ? null : sha256(text)];
      }),
    ),
    evidence: {
      path: now.path,
      url: `https://github.com/${config.name}/blob/${c.questionCommit}/${now.path}`,
      bytes: Buffer.byteLength(answerFile),
    },
  };
}

/** Case i's cell. Cycles through all 16 kind x scenario pairs, each kind in turn. */
export const cell = (i: number): { kind: FactKind; scenario: Scenario } => ({
  kind: FACT_KINDS[i % 4]!,
  scenario: SCENARIOS[(i + Math.floor(i / 4)) % 4]!,
});

export interface MineResult {
  cases: Case[];
  /** Distinct changed facts found, before pinning: the ceiling on set size. */
  pool: Record<string, Record<FactKind, number>>;
}

export function mine(config: MineConfig, open: (r: RepoConfig) => Repo, count: number): MineResult {
  const changed: Candidate[] = [];
  const unchanged: Candidate[] = [];
  const pool: MineResult["pool"] = {};
  for (const repoConfig of config.repos) {
    const history = new History(open(repoConfig), repoConfig);
    const seen: Record<FactKind, Set<string>> = {
      signature: new Set(),
      config_key: new Set(),
      file_location: new Set(),
      api_behaviour: new Set(),
    };
    for (const c of pairs(history, config)) {
      if (!sameValue(c.old, c.now)) {
        changed.push(c);
        seen[c.old.kind].add(factId(c.old));
      } else if (fileChanged(c)) {
        unchanged.push(c);
      }
    }
    pool[repoConfig.name] = {
      signature: seen.signature.size,
      config_key: seen.config_key.size,
      file_location: seen.file_location.size,
      api_behaviour: seen.api_behaviour.size,
    };
  }

  const queues = {
    changed: shuffled(changed, config.seed, candidateId),
    unchanged: shuffled(unchanged, config.seed, candidateId),
  };
  // Pinning walks git history, and a skipped candidate comes up again for the next case.
  const pins = new Map<Candidate, Candidate | null>();
  const pin = (c: Candidate): Candidate | null => {
    if (!pins.has(c)) pins.set(c, pinChange(c));
    return pins.get(c)!;
  };
  const usedFacts = new Set<string>();
  const usedCommits = new Set<string>();
  const perRepo = new Map<string, number>();
  const cases: Case[] = [];
  for (let i = 0; i < count; i++) {
    const { kind, scenario } = cell(i);
    const queue = scenario === "unchanged" ? queues.unchanged : queues.changed;
    const load = (c: Candidate): number => perRepo.get(c.history.config.name) ?? 0;
    // Least-used repo first; sort is stable, so ties keep the seeded order.
    const ordered = queue.filter((c) => c.old.kind === kind).sort((a, b) => load(a) - load(b));
    for (const c of ordered) {
      const fact = `${c.history.config.name}|${factId(c.old)}`;
      if (usedFacts.has(fact)) continue;
      const pinned = scenario === "unchanged" ? c : pin(c);
      // One case per change, so a single mass rename cannot fill the set.
      const change = `${kind}|${scenario === "unchanged"}|${pinned?.questionCommit}`;
      if (!pinned || usedCommits.has(change)) continue;
      usedFacts.add(fact);
      usedCommits.add(change);
      perRepo.set(c.history.config.name, load(c) + 1);
      cases.push(build(pinned, scenario, config.seed));
      break;
    }
  }
  return { cases, pool };
}
