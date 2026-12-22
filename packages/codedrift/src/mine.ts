import { createHash } from "node:crypto";
import type { Fact } from "./extract.ts";
import type { Repo } from "./git.ts";
import { noteText, questionText } from "./phrase.ts";
import { FACT_KINDS, normalize } from "./score.ts";
import type { FactKind } from "./score.ts";
import { SITUATIONS } from "./types.ts";
import type { Case, MineConfig, Mode, Note, RepoConfig, Scan, Scenario, Span } from "./types.ts";

const DISTRACTORS = 24;
const SAME_FILE = 8;
const PER_REPO = 300; // candidates kept per repo, kind and shape
const DAY = 86_400_000;

export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** Stable pseudo-random order: depends only on the seed and each item's own identity. */
const shuffled = <T>(items: T[], seed: string, id: (item: T) => string): T[] =>
  items
    .map((item) => ({ item, rank: sha256(`${seed}|${id(item)}`) }))
    .sort((a, b) => (a.rank < b.rank ? -1 : 1))
    .map(({ item }) => item);

/** Stable pseudo-random integer in [from, to). */
const between = (seed: string, from: number, to: number): number =>
  from + (Number.parseInt(sha256(seed).slice(0, 12), 16) % (to - from));

type Topic = Omit<Fact, "value">;
const topicOf = (f: Topic): string => [f.form, f.path, f.name, f.param ?? ""].join("|");
const fileOf = (f: Fact): string => (f.form === "location" ? f.value : f.path);
/** `Client.get` -> [`Client`, `get`]. Config keys are paths through a file, not members. */
const parts = (f: Topic): string[] => f.name.split(/\.|::/);

type Shape = "changed" | "unchanged" | "reverted";
const shapeOf = (s: Scenario): Shape => (s === "unchanged" || s === "reverted" ? s : "changed");

interface Commit {
  at: number;
  sha: string;
  date: string;
}

/** A fact's history, cut down to the commits one case needs. */
export interface Candidate {
  repo: string;
  topic: Topic;
  shape: Shape;
  /** Where the first note is written, and what is true there. */
  first: Commit;
  before: string;
  /** Null when the value never changed. */
  change: Commit | null;
  /** Where the second note is written, if the case has one, and what is true there. */
  second: Commit;
  after: string;
  /** Where the question is asked. */
  question: Commit;
}

const candidateId = (c: Candidate): string =>
  `${c.repo}|${topicOf(c.topic)}|${c.shape}|${c.first.sha}`;

const blobAt = (scan: Scan, path: string, at: number): string | null =>
  scan.files[path]?.findLast(([from]) => from <= at)?.[1] ?? null;

// Bookkeeping that every release touches, and names nobody could look up.
const worthAsking = (topic: Topic, value: string): boolean =>
  !/[`\p{Co}]/u.test(value) && // would break the note's quoting, or has no visible form
  !(topic.kind === "api_behaviour" && (/ver$/i.test(topic.name) || /\d+\.\d+\.\d+/.test(value))) &&
  // A plain word like `patch` is also the name of a dozen methods.
  !(topic.kind === "file_location" && !/[A-Z_]|.{8}/.test(topic.name));

export function candidates(repo: string, scan: Scan, seed: string): Candidate[] {
  const commit = (at: number): Commit => ({ at, ...scan.commits[at]! });
  const time = (at: number): number => Date.parse(scan.commits[at]!.date);
  const found: Candidate[] = [];
  for (const { fact: topic, spans } of scan.tracks) {
    const id = `${seed}|${repo}|${topicOf(topic)}`;
    const add = (shape: Shape, old: Span, mid: Span, last: Span): void => {
      const pick = `${id}|${shape}|${old.from}`;
      const first = between(`${pick}|first`, old.from, old.to);
      let question: number;
      if (shape === "unchanged") {
        // The file has to be edited in between, or a file hash would settle the case.
        const path = fileOf({ ...topic, value: old.value });
        const edit = scan.files[path]?.find(([at]) => at > first && at < old.to);
        if (!edit) return;
        question = between(`${pick}|question`, edit[0], old.to);
        if (blobAt(scan, path, first) === blobAt(scan, path, question)) return; // edited back
      } else {
        question = between(`${pick}|question`, last.from, last.to);
      }
      const second = between(`${pick}|second`, mid.from, Math.min(mid.to, question + 1));
      // Commit dates can run backwards, and notes need an order a reader can trust.
      if (shape === "unchanged") {
        if (time(question) - time(first) < DAY) return;
      } else if (time(second) - time(first) < DAY || time(question) < time(second)) return;
      found.push({
        repo,
        topic,
        shape,
        first: commit(first),
        before: old.value,
        change: shape === "unchanged" ? null : commit(mid.from),
        second: commit(second),
        after: mid.value,
        question: commit(question),
      });
    };
    for (const [i, old] of spans.entries()) {
      if (!worthAsking(topic, old.value)) continue;
      add("unchanged", old, old, old);
      const mid = spans[i + 1];
      // A gap means the fact was missing or ambiguous for a while: no clean change.
      if (mid?.from !== old.to || !worthAsking(topic, mid.value)) continue;
      add("changed", old, mid, mid);
      const last = spans[i + 2];
      const same = last && normalize(topic.kind, last.value) === normalize(topic.kind, old.value);
      if (same && last.from === mid.to) add("reverted", old, mid, last);
    }
  }
  const groups = Map.groupBy(found, (c) => `${c.topic.kind}|${c.shape}`);
  return [...groups.values()].flatMap((g) => shuffled(g, seed, candidateId).slice(0, PER_REPO));
}

const isBoolean = (value: string): boolean => /^(true|false)$/i.test(value);

/** Whether `text` contains `value` on its own, not inside a longer word. */
const contains = (text: string, value: string): boolean => {
  const bare = value.replace(/^(["'`])(.*)\1$/, "$2").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<!\\w)${bare}(?!\\w)`).test(text);
};

/**
 * Whether the checkout itself gives away the old value: a changelog entry, a comment, a shim
 * left behind. Errs towards yes, because a leaked answer would credit memory for reading code.
 */
export function leaks(repo: Repo, c: Candidate): boolean {
  const { topic, before, after } = c;
  const at = c.question.sha;
  const names = topic.form === "key" ? [topic.name.split(".").at(-1)!] : parts(topic);
  const short = names.at(-1) === "__init__" ? names.at(-2)! : names.at(-1)!;
  if (topic.form === "params" || topic.form === "location") {
    const split = (v: string): string[] =>
      topic.form === "params" ? v.split(", ") : v.replace(/\.\w+$/, "").split("/");
    const gone = split(before).filter((p) => !split(after).includes(p));
    if (gone.length === 0) return true; // the old value could be guessed from the new one
    if (topic.form === "location" && repo.mentions(at, short, before)) return true;
    const near = repo.around(at, short);
    return gone.every((p) => contains(near, p));
  }
  return contains(repo.around(at, topic.param ?? short), before);
}

/** Case i's cell. Any 12 in a row cover every situation once, any 48 every pair with a kind. */
export const cell = (i: number): { kind: FactKind; mode: Mode; scenario: Scenario } => ({
  kind: FACT_KINDS[i % 4]!,
  ...SITUATIONS[(Math.floor(i / 4) + 3 * (i % 4)) % SITUATIONS.length]!,
});

function build(
  c: Candidate,
  { mode, scenario }: { mode: Mode; scenario: Scenario },
  scan: Scan,
  repo: Repo,
  seed: string,
): Case {
  const id = sha256(`${seed}|${candidateId(c)}|${mode}|${scenario}`).slice(0, 8);
  const time = (commit: Commit): number => Date.parse(commit.date);
  // Two of four agents, drawn per case, so that a name never hints at who is right.
  const agents = shuffled([1, 2, 3, 4], `${seed}|${id}|agents`, String);
  const drafts: { fact: Fact; commit: Commit; agent: number; received: number }[] = [];
  const paired = scenario !== "drifted" && scenario !== "unchanged";
  drafts.push({
    fact: { ...c.topic, value: c.before },
    commit: c.first,
    agent: agents[0]!,
    received: scenario === "late_sync" ? time(c.second) + 2 * DAY : time(c.first),
  });
  if (paired) {
    const fact = { ...c.topic, value: c.after };
    drafts.push({ fact, commit: c.second, agent: agents[1]!, received: time(c.second) });
  }

  const current = scenario === "unchanged" || scenario === "reverted" ? c.before : c.after;
  const path = fileOf({ ...c.topic, value: current });
  const others = scan.tracks.flatMap(({ fact: topic, spans }) => {
    const span = spans.find((s) => s.from <= c.question.at && c.question.at < s.to);
    if (!span || !worthAsking(topic, span.value)) return [];
    // Skip notes that could give the answer away.
    const locating = topic.form === "location" || c.topic.form === "location";
    if (locating && parts(topic)[0] === parts(c.topic)[0]) return [];
    if (topic.path === c.topic.path && topic.name === c.topic.name) return [];
    return [{ fact: { ...topic, value: span.value }, from: span.from }];
  });
  const mixed = shuffled(others, `${seed}|${id}`, (o) => topicOf(o.fact));
  const near = mixed.filter((o) => fileOf(o.fact) === path).slice(0, SAME_FILE);
  const far = mixed.filter((o) => !near.includes(o)).slice(0, DISTRACTORS - near.length);
  for (const { fact, from } of [...near, ...far]) {
    const pick = `${seed}|${id}|${topicOf(fact)}`;
    const at = between(pick, from, c.question.at + 1);
    const commit = { at, ...scan.commits[at]! };
    drafts.push({ fact, commit, agent: between(`${pick}|agent`, 1, 5), received: time(commit) });
  }

  const files = [...new Set(drafts.map((d) => fileOf(d.fact)))].sort();
  const blobs = repo.blobs(
    drafts
      .map((d) => blobAt(scan, fileOf(d.fact), d.commit.at)!)
      .concat([path, ...files].flatMap((f) => blobAt(scan, f, c.question.at) ?? [])),
  );
  const notes = drafts.map(
    ({ fact, commit, agent, received }): Note => ({
      // Opaque id: must not reveal which note is the old one.
      id: `n-${sha256(`${seed}|${id}|${topicOf(fact)}|${commit.sha}`).slice(0, 8)}`,
      repo: c.repo,
      topic: topicOf(fact),
      text: noteText(c.repo, fact, between(`${seed}|${id}|${topicOf(fact)}|${commit.sha}`, 0, 2)),
      value: fact.value,
      agent: `agent-${agent}`,
      machine: `machine-${agent}`,
      commit: commit.sha,
      writtenAt: commit.date,
      receivedAt: new Date(received).toISOString(),
      file: fileOf(fact),
      fileSha256: sha256(blobs.get(blobAt(scan, fileOf(fact), commit.at)!)!),
    }),
  );
  const about = notes.slice(0, paired ? 2 : 1);
  const answer = mode === "past" ? c.before : current;
  const other = answer === c.before ? c.after : c.before;
  const atQuestion = (path: string): string | null => {
    const blob = blobAt(scan, path, c.question.at);
    return blob === null ? null : blobs.get(blob)!;
  };
  const asked = mode === "past" ? c.first : c.question;
  return {
    id: [c.repo.split("/")[1], c.topic.kind, mode, scenario, id].join("-").replaceAll("_", "-"),
    repo: c.repo,
    kind: c.topic.kind,
    mode,
    scenario,
    questionCommit: c.question.sha,
    questionDate: c.question.date,
    askedCommit: asked.sha,
    changeCommit: c.change?.sha ?? null,
    question: questionText(c.repo, c.topic, mode, asked),
    answer,
    wrongVersion: scenario === "unchanged" ? null : other,
    current,
    notes: about,
    distractors: notes.slice(about.length),
    staleNoteIds: about.filter((n) => n.value !== current).map((n) => n.id),
    filesAtQuestion: Object.fromEntries(
      files.map((f) => {
        const text = atQuestion(f);
        return [f, text === null ? null : sha256(text)];
      }),
    ),
    evidence: {
      path,
      url: `https://github.com/${c.repo}/blob/${c.question.sha}/${path}`,
      bytes: Buffer.byteLength(atQuestion(path)!),
    },
  };
}

export interface MineResult {
  cases: Case[];
  /** Usable changed facts per repo and kind: the ceiling on set size. */
  pool: Record<string, Record<FactKind, number>>;
}

export interface Sources {
  scan: (repo: RepoConfig) => Scan;
  open: (repo: RepoConfig) => Repo;
}

/** Scarce cells pick first: reverts are rare, and `past` rejects every change that leaks. */
const scarcity = ({ mode, scenario }: { mode: Mode; scenario: Scenario }): number => {
  if (scenario === "reverted") return 0;
  if (scenario === "unchanged") return 3;
  return mode === "past" ? 1 : 2;
};

export function mine(config: MineConfig, sources: Sources, count: number): MineResult {
  const queues = new Map<string, Candidate[]>();
  const pool: MineResult["pool"] = {};
  for (const repo of config.repos) {
    const all = candidates(repo.name, sources.scan(repo), config.seed);
    const changed = (kind: FactKind): number =>
      new Set(all.filter((c) => c.topic.kind === kind && c.change).map((c) => topicOf(c.topic)))
        .size;
    pool[repo.name] = {
      signature: changed("signature"),
      config_key: changed("config_key"),
      file_location: changed("file_location"),
      api_behaviour: changed("api_behaviour"),
    };
    for (const c of all) {
      const key = `${c.topic.kind}|${c.shape}`;
      queues.set(key, [...(queues.get(key) ?? []), c]);
    }
  }
  for (const [key, queue] of queues) queues.set(key, shuffled(queue, config.seed, candidateId));

  const repos = new Map(config.repos.map((r) => [r.name, r]));
  const opened = new Map<string, Repo>();
  const open = (name: string): Repo => {
    const repo = opened.get(name) ?? sources.open(repos.get(name)!);
    opened.set(name, repo);
    return repo;
  };
  const leaking = new Map<Candidate, boolean>();
  const usable = (c: Candidate, mode: Mode): boolean => {
    if (mode === "current") return true;
    if (isBoolean(c.before)) return false; // a coin flip would be right half the time
    if (mode === "unseen" || c.shape === "unchanged") return true;
    if (!leaking.has(c)) leaking.set(c, leaks(open(c.repo), c));
    return !leaking.get(c);
  };

  const used = new Set<string>();
  const load = new Map<string, number>();
  const chosen: { index: number; candidate: Candidate }[] = [];
  const order = Array.from({ length: count }, (_, i) => i).sort(
    (a, b) => scarcity(cell(a)) - scarcity(cell(b)) || a - b,
  );
  for (const index of order) {
    const { kind, mode, scenario } = cell(index);
    const queue = queues.get(`${kind}|${shapeOf(scenario)}`) ?? [];
    const uses = (c: Candidate): number =>
      1000 * (load.get(`${c.repo}|${kind}`) ?? 0) + (load.get(c.repo) ?? 0);
    // One case per fact name and one per change, so a mass rename cannot fill the set.
    const claims = (c: Candidate): string[] => [
      `${c.repo}|${c.topic.kind}|${c.topic.name}|${c.topic.param ?? ""}`,
      ...(c.change ? [`${c.repo}|${kind}|${c.change.sha}`] : []),
    ];
    // Least-used repo first; the sort is stable, so ties keep the seeded order.
    const candidate = queue
      .filter((c) => !claims(c).some((k) => used.has(k)))
      .sort((a, b) => uses(a) - uses(b))
      .find((c) => usable(c, mode));
    if (!candidate) continue;
    for (const k of claims(candidate)) used.add(k);
    for (const k of [candidate.repo, `${candidate.repo}|${kind}`])
      load.set(k, (load.get(k) ?? 0) + 1);
    chosen.push({ index, candidate });
  }

  // One repo at a time: all scans together would not fit in memory.
  const built = new Map<number, Case>();
  for (const [name, group] of Map.groupBy(chosen, (c) => c.candidate.repo)) {
    const scan = sources.scan(repos.get(name)!);
    for (const { index, candidate } of group) {
      built.set(index, build(candidate, cell(index), scan, open(name), config.seed));
    }
  }
  return { cases: order.sort((a, b) => a - b).flatMap((i) => built.get(i) ?? []), pool };
}
