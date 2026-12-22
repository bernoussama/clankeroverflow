import { FileReader, languageOf } from "./extract.ts";
import type { Fact, FileFacts } from "./extract.ts";
import type { Repo } from "./git.ts";
import { normalize } from "./score.ts";
import type { Scan, Track } from "./types.ts";

const CHUNK = 100;
const MAX_BYTES = 400_000; // larger source files are generated

export const topicOf = (f: Omit<Fact, "value">): string =>
  [f.form, f.path, f.name, f.param ?? ""].join("|");

/** Replay a repo's history commit by commit and record when every fact held which value. */
export function scan(repo: Repo, head: string, window: number): Scan {
  const history = repo.history(head, window);
  const tracks = new Map<string, Track>();
  const files: Scan["files"] = {};
  const readers = new Map<string, FileReader>();
  const held = new Map<string, FileFacts>();
  /** name -> file -> whether that file exports it. */
  const definers = new Map<string, Map<string, boolean>>();

  const end = (topic: string, at: number): void => {
    const last = tracks.get(topic)?.spans.at(-1);
    if (last?.to === history.length) last.to = at;
  };
  const begin = ({ value, ...fact }: Fact, at: number): void => {
    const topic = topicOf(fact);
    const track = tracks.get(topic) ?? { fact, spans: [] };
    tracks.set(topic, track);
    const last = track.spans.at(-1);
    // Differences the scorer would ignore, like quote style, are not changes.
    const same = last && normalize(fact.kind, last.value) === normalize(fact.kind, value);
    if (same && last.to === at) last.to = history.length;
    else track.spans.push({ from: at, to: history.length, value });
  };

  for (let start = 0; start < history.length; start += CHUNK) {
    const chunk = history.slice(start, start + CHUNK).map((c) => ({
      ...c,
      changes: c.changes.filter((f) => languageOf(f.path) !== null),
    }));
    const sources = repo.blobs(
      chunk.flatMap((c) => c.changes.flatMap((f) => (f.blob === null ? [] : [f.blob]))),
    );
    for (const [offset, commit] of chunk.entries()) {
      const at = start + offset;
      const touched = new Set<string>();
      for (const { path, blob } of commit.changes) {
        (files[path] ??= []).push([at, blob]);
        const source = blob === null ? "" : sources.get(blob)!;
        const reader = readers.get(path) ?? new FileReader(path);
        const usable = blob !== null && source.length <= MAX_BYTES;
        const now = usable ? reader.read(source) : { facts: [], names: [] };
        if (usable) readers.set(path, reader);
        else {
          reader.close();
          readers.delete(path);
        }
        const before = held.get(path);
        for (const f of before?.facts ?? []) end(topicOf(f), at);
        for (const f of now.facts) begin(f, at);
        for (const { name } of before?.names ?? []) {
          definers.get(name)!.delete(path);
          touched.add(name);
        }
        for (const { name, exported } of now.names) {
          const by = definers.get(name) ?? new Map<string, boolean>();
          definers.set(name, by.set(path, exported));
          touched.add(name);
        }
        held.set(path, now);
      }
      for (const name of touched) {
        const fact = { kind: "file_location", form: "location", path: "", name } as const;
        end(topicOf(fact), at);
        // A name defined in two files has no single right answer.
        const by = [...definers.get(name)!];
        if (by.length === 1 && by[0]![1]) begin({ ...fact, value: by[0]![0] }, at);
      }
    }
  }
  for (const reader of readers.values()) reader.close();
  return {
    commits: history.map(({ sha, date }) => ({ sha, date })),
    tracks: [...tracks.values()],
    files,
  };
}
