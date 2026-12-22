import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { RepoConfig } from "./types.ts";

export class Repo {
  private readonly blobs = new Map<string, string>();
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  /** Clone on first use, and fetch only when the pinned commit is missing. */
  static open(config: RepoConfig, cacheDir: string): Repo {
    mkdirSync(cacheDir, { recursive: true });
    const dir = join(cacheDir, `${config.name.replace("/", "__")}.git`);
    const url = `https://github.com/${config.name}`;
    if (!existsSync(dir)) run(["clone", "--quiet", "--bare", "--single-branch", url, dir]);
    const repo = new Repo(dir);
    if (spawnSync("git", ["--git-dir", dir, "cat-file", "-e", config.head]).status !== 0) {
      repo.git(["fetch", "--quiet", url, config.head]);
    }
    return repo;
  }

  git(args: string[], input?: string): Buffer {
    return run(["--git-dir", this.dir, ...args], input);
  }

  lines(args: string[]): string[] {
    return this.git(args).toString("utf8").split("\n").filter(Boolean);
  }

  /** path -> blob id for files at `commit` that `want` accepts. */
  tree(commit: string, want: (path: string) => boolean): Map<string, string> {
    const files = new Map<string, string>();
    for (const line of this.lines(["ls-tree", "-r", "--full-tree", commit])) {
      const [meta, path] = line.split("\t") as [string, string];
      if (meta.includes(" blob ") && want(path)) files.set(path, meta.split(" ")[2]!);
    }
    return files;
  }

  /** Read many blobs through one git process. */
  load(ids: Iterable<string>): void {
    const missing = [...new Set(ids)].filter((id) => !this.blobs.has(id));
    if (missing.length === 0) return;
    const out = this.git(["cat-file", "--batch"], `${missing.join("\n")}\n`);
    let at = 0;
    for (const id of missing) {
      const eol = out.indexOf(10, at);
      const size = Number(out.toString("utf8", at, eol).split(" ")[2]);
      this.blobs.set(id, out.toString("utf8", eol + 1, eol + 1 + size));
      at = eol + 1 + size + 1;
    }
  }

  blob(id: string): string {
    this.load([id]);
    return this.blobs.get(id)!;
  }

  date(commit: string): Date {
    return new Date(this.lines(["show", "-s", "--format=%cI", commit])[0]!);
  }
}

function run(args: string[], input?: string): Buffer {
  const result = spawnSync("git", args, { input, maxBuffer: 1 << 30 });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.error ?? result.stderr}`);
  }
  return result.stdout;
}
