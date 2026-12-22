import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "vitest";

import { alternateUrl, runCodeStaleness } from "./code-staleness";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

test("flags exactly the replayed fixes whose files changed later, per git", async () => {
  const repo = mkdtempSync(join(tmpdir(), "clanker-staleness-test-"));
  directories.push(repo);
  const run = (...args: string[]) =>
    execFileSync("git", [
      "-C",
      repo,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      ...args,
    ]);
  run("init", "-q");
  const commit = (file: string, body: string, subject: string) => {
    writeFileSync(join(repo, file), body);
    run("add", file);
    run("commit", "-q", "-m", subject);
  };
  commit("db.ts", "pool 10\n", "fix pool exhaustion in db");
  commit("cache.ts", "ttl 5\n", "fix cache ttl drift");
  commit("db.ts", "pool 20\n", "raise pool size again");

  const report = await runCodeStaleness(repo, 10);
  expect(report).toMatchObject({
    notes: 3,
    // Only the first db.ts fix: its file changed in the third commit.
    changedPerGit: 1,
    flagged: 1,
    disagreements: [],
    changedReachable: { relevance: 1, default: 1 },
    freshReachable: { relevance: 2, default: 2 },
  });
});

test("the eval's other machine writes the same remote in the other syntax", () => {
  expect(alternateUrl("https://github.com/acme/app")).toBe("git@github.com:acme/app");
  expect(alternateUrl("git@github.com:acme/app")).toBe("https://github.com/acme/app");
  expect(alternateUrl("ssh://git@github.com/acme/app")).toBe("https://github.com/acme/app");
});
