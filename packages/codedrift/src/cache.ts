import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Repo } from "./git.ts";
import type { MineConfig, RepoConfig, Scan } from "./types.ts";

const SRC = dirname(fileURLToPath(import.meta.url));
const WORKERS = 3;

/** Scans depend on the pinned head, the window and the code that reads the history. */
function scanPath(repo: RepoConfig, window: number, cacheDir: string): string {
  const hash = createHash("sha256").update(`${repo.head}|${window}`);
  for (const file of ["extract.ts", "git.ts", "scan.ts", "score.ts"]) {
    hash.update(readFileSync(join(SRC, file)));
  }
  const name = repo.name.replace("/", "__");
  return join(cacheDir, "scans", `${name}.${hash.digest("hex").slice(0, 12)}.json`);
}

export const loadScan = (repo: RepoConfig, window: number, cacheDir: string): Scan =>
  JSON.parse(readFileSync(scanPath(repo, window, cacheDir), "utf8")) as Scan;

export async function saveScan(repo: RepoConfig, window: number, cacheDir: string): Promise<void> {
  const { scan } = await import("./scan.ts"); // loads the parsers, which only scanning needs
  const path = scanPath(repo, window, cacheDir);
  mkdirSync(dirname(path), { recursive: true });
  const result = scan(Repo.open(repo, cacheDir, window), repo.head, window);
  writeFileSync(`${path}.part`, JSON.stringify(result));
  renameSync(`${path}.part`, path);
}

/** Scan every repo that has no cached scan, a few at a time, each in its own process. */
export async function scanAll(config: MineConfig, cacheDir: string): Promise<void> {
  const queue = config.repos.filter((r) => !existsSync(scanPath(r, config.window, cacheDir)));
  const total = queue.length;
  let done = 0;
  const worker = async (): Promise<void> => {
    for (let repo = queue.shift(); repo; repo = queue.shift()) {
      const args = [join(SRC, "cli.ts"), "scan", "--repo", repo.name, "--cache", cacheDir];
      await promisify(execFile)(process.execPath, args);
      console.error(`scanned ${repo.name} (${++done}/${total})`);
    }
  };
  await Promise.all(Array.from({ length: WORKERS }, worker));
}
