import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { checkoutOf, remoteIdentity, type CodeAnchor } from "../mcp/code-anchors";
import { LocalKnowledgeBackend } from "../mcp/knowledge";

/**
 * Code-staleness eval: replays a repo's recent history as saved fixes and
 * checks that the ones whose code has since changed are flagged and lose
 * rank to fresh ones, while staying reachable.
 *
 * Each of the last N non-merge commits C becomes one fix note (title = commit
 * subject), anchored to the files C modified, hashed as they were at C. The
 * notes are checked in a fresh clone at HEAD with the same origin, standing in
 * for another machine: anchors carry only repo identity and relative paths. Ground truth for
 * "changed" comes from `git diff --name-only C HEAD`, independently of the
 * hashing. Each note is then searched by its own subject, ranked by relevance
 * alone (include_stale) and by the default ranking.
 *
 * A changed file does not prove a fix is wrong; `changedShare` is how much of
 * a team's memory this rule would flag, not a correctness rate.
 */

export type StalenessReport = {
  repo: string;
  head: string;
  commits: number;
  notes: number;
  /** Notes with at least one anchored file changed or removed since their commit (per git). */
  changedPerGit: number;
  /** Notes the store flags codeChanged. Must equal changedPerGit. */
  flagged: number;
  /** Notes where git and the store disagree. */
  disagreements: string[];
  changedShare: number;
  /** Searches (top 5) where a changed note ranks above a fresh one. */
  inversions: { relevance: number; default: number };
  /** Searches whose rank-1 hit is a changed note. */
  changedTop1: { relevance: number; default: number };
  /** Changed notes still in the top 5 for their own subject (reachable, flagged). */
  changedReachable: { relevance: number; default: number };
  /** Fresh notes in the top 5 for their own subject. */
  freshReachable: { relevance: number; default: number };
};

const git = (repo: string, args: string[]) =>
  execFileSync("git", ["-C", repo, ...args], { maxBuffer: 64 * 1024 * 1024 });

/** Up to 20 of `paths` at `sha`, skipping files production would not anchor (over 5 MiB). */
function files(repo: string, paths: string[], sha: string) {
  const out: Array<{ path: string; content: Buffer }> = [];
  for (const path of paths) {
    if (out.length >= 20) break;
    const content = git(repo, ["show", `${sha}:${path}`]);
    if (content.length > 5 * 1024 * 1024) continue;
    out.push({ path, content });
  }
  return out;
}
/** The same remote in the other syntax: https://host/path <-> git@host:path (ssh:// on port 22 -> https). */
export function alternateUrl(url: string) {
  const https = /^https?:\/\/(?:[^@/]+@)?([^/:]+)\/(.+)$/.exec(url);
  if (https) return `git@${https[1]}:${https[2]}`;
  const ssh = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::22)?\/(.+)$/.exec(url);
  if (ssh) return `https://${ssh[1]}/${ssh[2]}`;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]{2,}):(?!\/\/)(.+)$/.exec(url);
  return scp ? `https://${scp[1]}/${scp[2]}` : url;
}

export async function runCodeStaleness(repo: string, commits: number): Promise<StalenessReport> {
  const head = git(repo, ["rev-parse", "HEAD"]).toString().trim();
  const work = mkdtempSync(join(tmpdir(), "clanker-staleness-"));
  const current = join(work, "head");
  try {
    // "Another machine": a separate clone at HEAD with the same origin URL, so
    // it has the same repository identity but no path in common with `repo`.
    execFileSync("git", ["clone", "-q", "--no-checkout", repo, current]);
    git(current, ["checkout", "-q", head]);
    const sourceOrigin = (() => {
      try {
        return git(repo, ["config", "--get", "remote.origin.url"]).toString().trim();
      } catch {
        return "";
      }
    })();
    const origin =
      (sourceOrigin && remoteIdentity(sourceOrigin) && sourceOrigin) ||
      "https://eval.invalid/acme/code-staleness";
    // The identity is derived from the source's URL, and the clone gets an
    // equivalent URL in the other syntax (https <-> scp), so a normalization
    // mismatch between machines shows up as disagreements.
    const identity = remoteIdentity(origin)!;
    git(current, ["remote", "set-url", "origin", alternateUrl(origin)]);
    if (checkoutOf(current).repo !== identity)
      throw new Error("clone identity differs from the source's");
    const store = new LocalKnowledgeBackend({
      dbPath: join(work, "notes.sqlite"),
      checkoutDir: current,
    });

    const shas = git(repo, ["log", "--no-merges", `-n${commits}`, "--format=%H", "HEAD"])
      .toString()
      .trim()
      .split("\n")
      .filter(Boolean);
    type Note = { id: string; sha: string; subject: string; changed: boolean };
    const notes: Note[] = [];
    for (const sha of shas) {
      const subject = git(repo, ["log", "-1", "--format=%s", sha]).toString().trim();
      // NUL-delimited so quoted/unusual names round-trip; no rename detection,
      // so a rename is a delete plus an add on both sides.
      const names = (args: string[]) => git(repo, args).toString().split("\0").filter(Boolean);
      const blobs = files(
        repo,
        names([
          "diff-tree",
          "--root",
          "--no-commit-id",
          "--name-only",
          "-r",
          "-z",
          "--no-renames",
          "--diff-filter=AM",
          sha,
        ]),
        sha,
      );
      if (blobs.length === 0) continue;
      const anchors: CodeAnchor[] = blobs.map(({ path, content }) => ({
        repo: identity,
        path,
        sha256: createHash("sha256").update(content).digest("hex"),
      }));
      const since = new Set(names(["diff", "--name-only", "-z", "--no-renames", sha, "HEAD"]));
      const stored = await store.remember({
        kind: "fix",
        title: subject,
        content: `${subject}\nFiles: ${blobs.map((b) => b.path).join(", ")}`,
        sourceDigest: `git:${sha}`,
        codeAnchors: anchors,
      });
      notes.push({ id: stored.id, sha, subject, changed: blobs.some((b) => since.has(b.path)) });
    }

    const report: StalenessReport = {
      repo,
      head,
      commits: shas.length,
      notes: notes.length,
      changedPerGit: notes.filter((n) => n.changed).length,
      flagged: 0,
      disagreements: [],
      changedShare: 0,
      inversions: { relevance: 0, default: 0 },
      changedTop1: { relevance: 0, default: 0 },
      changedReachable: { relevance: 0, default: 0 },
      freshReachable: { relevance: 0, default: 0 },
    };
    for (const note of notes) {
      const flagged = (await store.get(note.id, false)).item.codeChanged === true;
      if (flagged) report.flagged += 1;
      if (flagged !== note.changed) report.disagreements.push(note.sha);
      for (const mode of ["relevance", "default"] as const) {
        const hits = await store.search({
          query: note.subject,
          limit: 5,
          includeStale: mode === "relevance",
        });
        const firstFresh = hits.findIndex((i) => !i.codeChanged);
        if (firstFresh > 0 && hits.slice(0, firstFresh).some((i) => i.codeChanged))
          report.inversions[mode] += 1;
        if (hits[0]?.codeChanged) report.changedTop1[mode] += 1;
        if (hits.some((i) => i.id === note.id))
          (note.changed ? report.changedReachable : report.freshReachable)[mode] += 1;
      }
    }
    report.changedShare = notes.length ? report.flagged / notes.length : 0;
    store.close();
    return report;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      repo: { type: "string", default: process.cwd() },
      commits: { type: "string", default: "60" },
      out: { type: "string" },
    },
  });
  const report = await runCodeStaleness(resolve(values.repo!), Number(values.commits));
  const text = JSON.stringify(report, null, 2);
  if (values.out) writeFileSync(values.out, `${text}\n`);
  console.log(text);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
