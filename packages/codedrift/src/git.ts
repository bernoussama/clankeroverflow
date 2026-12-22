import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { RepoConfig } from "./types.ts";

export interface Change {
  path: string;
  /** Null when the commit deleted the file. */
  blob: string | null;
}

export class Repo {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  /** Clone on first use, only as deep as the mining window needs. */
  static open(config: RepoConfig, cacheDir: string, window: number): Repo {
    mkdirSync(cacheDir, { recursive: true });
    const dir = join(cacheDir, `${config.name.replace("/", "__")}.git`);
    const url = `https://github.com/${config.name}`;
    const depth = `--depth=${window + 1}`;
    if (!existsSync(dir)) {
      run(["clone", "--quiet", "--bare", "--single-branch", depth, url, dir]);
    }
    const repo = new Repo(dir);
    if (spawnSync("git", ["--git-dir", dir, "cat-file", "-e", config.head]).status !== 0) {
      repo.git(["fetch", "--quiet", depth, url, config.head]);
    }
    return repo;
  }

  private git(args: string[], input?: string): Buffer {
    return run(["--git-dir", this.dir, ...args], input);
  }

  /** The last `window` first-parent commits, oldest first, each with the files it changed. */
  history(head: string, window: number): { sha: string; date: string; changes: Change[] }[] {
    const log = this.git([
      "-c",
      "core.quotePath=false",
      "log",
      "--first-parent",
      "--diff-merges=first-parent",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      "--reverse",
      `--max-count=${window}`,
      "--format=%x00%H %cI",
      head,
    ]).toString("utf8");
    const commits = log
      .split("\0")
      .slice(1)
      .map((entry) => {
        const [header, ...lines] = entry.split("\n").filter(Boolean);
        const [sha, date] = header!.split(" ") as [string, string];
        const changes = lines.map((line): Change => {
          const [meta, path] = line.split("\t") as [string, string];
          const blob = meta.split(" ")[3]!;
          return { path, blob: /^0+$/.test(blob) ? null : blob };
        });
        return { sha, date: new Date(date).toISOString(), changes };
      });
    // The oldest commit stands for everything that already existed.
    const first = commits[0]!;
    first.changes = this.git(["-c", "core.quotePath=false", "ls-tree", "-r", first.sha])
      .toString("utf8")
      .split("\n")
      .filter((line) => line.includes(" blob "))
      .map((line) => {
        const [meta, path] = line.split("\t") as [string, string];
        return { path, blob: meta.split(" ")[2]! };
      });
    return commits;
  }

  /** Read many blobs through one git process. */
  blobs(ids: Iterable<string>): Map<string, string> {
    const wanted = [...new Set(ids)];
    const out = this.git(["cat-file", "--batch"], wanted.map((id) => `${id}\n`).join(""));
    const found = new Map<string, string>();
    let at = 0;
    for (const id of wanted) {
      const eol = out.indexOf(10, at);
      const size = Number(out.toString("utf8", at, eol).split(" ")[2]);
      if (Number.isNaN(size)) throw new Error(`blob ${id} is missing`);
      found.set(id, out.toString("utf8", eol + 1, eol + 1 + size));
      at = eol + 1 + size + 1;
    }
    return found;
  }

  /** Every line within five lines of the whole word `word`, anywhere in the tree at `commit`. */
  around(commit: string, word: string): string {
    return this.grep(["-h", "-C5", "-e", word, commit]);
  }

  mentions(commit: string, word: string, path: string): boolean {
    return this.grep(["-l", "-e", word, commit, "--", path]) !== "";
  }

  private grep(args: string[]): string {
    const all = ["--git-dir", this.dir, "grep", "-I", "-F", "-w", ...args];
    return run(all, undefined, [0, 1]).toString("utf8"); // 1 = no match
  }
}

function run(args: string[], input?: string, ok: number[] = [0]): Buffer {
  const result = spawnSync("git", args, { input, maxBuffer: 1 << 30 });
  if (result.status === null || !ok.includes(result.status)) {
    throw new Error(`git ${args.join(" ")} failed: ${result.error ?? result.stderr}`);
  }
  return result.stdout;
}
