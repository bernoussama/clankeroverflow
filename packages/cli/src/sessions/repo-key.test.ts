import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { repoKey } from "./repo-key";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "repo-key-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]) {
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    stdio: "ignore",
  });
}

describe("repoKey", () => {
  it("is the same for the main checkout, its subdirs, and linked worktrees", () => {
    const main = join(tmp, "main");
    mkdirSync(join(main, "sub"), { recursive: true });
    git(main, "init", "-q");
    git(main, "commit", "-q", "--allow-empty", "-m", "init");
    const wt = join(tmp, "wt");
    git(main, "worktree", "add", "-q", "-b", "other", wt);

    expect(repoKey(main)).toBe(main);
    expect(repoKey(join(main, "sub"))).toBe(main);
    expect(repoKey(wt)).toBe(main);
  });

  it("is null outside a git repo", () => {
    const plain = join(tmp, "plain");
    mkdirSync(plain);
    expect(repoKey(plain)).toBeNull();
  });
});
