import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LocalKnowledgeBackend } from "../mcp/knowledge";

/**
 * Deterministic retrieval calibration (plan §3.10, §4.4).
 *
 * No network, no model: a fixed fixture corpus and a fixed query set are
 * replayed against the local SQLite backend to report Recall@3 and MRR.
 * The point values are diagnostics; the deliverable is the trend across
 * retrieval changes and a frozen number before held-out evaluation.
 */

type Fixture = {
  title: string;
  summary?: string;
  content: Record<string, unknown>;
  kind: "fix" | "fact" | "decision";
  repositoryId?: string;
};

type CalibrationQuery = {
  query: string;
  expectId: string;
};

export function calibrationFixtures(): Fixture[] {
  return [
    {
      title: "Port already in use in CI after fuser cleanup",
      summary: "EADDRINUSE survives fuser because TIME_WAIT holds the socket.",
      content: { fix: "bind port 0 after a graceful shutdown wait", code: "EADDRINUSE" },
      kind: "fix",
      repositoryId: "repo-ci",
    },
    {
      title: "Prisma with Neon pooling needs a direct URL for migrations",
      summary: "Pooled connections break migrate; use the direct endpoint.",
      content: { fix: "set directUrl for migrate deploy" },
      kind: "fact",
    },
    {
      title: "React Query rollback keeps stale cache on failed mutations",
      summary: "onMutate snapshot must be restored in onError.",
      content: { fix: "restore snapshot in onError, not onSettled" },
      kind: "fix",
    },
    {
      title: "Sentry sourcemaps require the release in both build and upload",
      summary: "Mismatched releases silently drop stack frames.",
      content: { fix: "pass the same release to the build and the CLI upload" },
      kind: "fact",
    },
    {
      title: "Decision: runner caching uses pnpm store paths",
      summary: "We pinned the store directory so CI caches are warm.",
      content: { scope: "ci", store: "pnpm" },
      kind: "decision",
    },
    {
      title: "TS2307 after switching to pnpm workspaces",
      summary: "Workspace packages need explicit exports.",
      content: { fix: "add exports map to package.json" },
      kind: "fix",
      repositoryId: "repo-ci",
    },
  ];
}

export function calibrationQueries(): CalibrationQuery[] {
  return [
    { query: "EADDRINUSE CI port", expectId: "port-already-in-use-in-ci-after-fuser-cleanup" },
    {
      query: "Neon prisma migrate direct url",
      expectId: "prisma-with-neon-pooling-needs-a-direct-url-for-migrations",
    },
    {
      query: "react query stale cache rollback",
      expectId: "react-query-rollback-keeps-stale-cache-on-failed-mutations",
    },
    {
      query: "sentry sourcemaps release mismatch",
      expectId: "sentry-sourcemaps-require-the-release-in-both-build-and-upload",
    },
    {
      query: "runner cache pnpm store",
      expectId: "decision-runner-caching-uses-pnpm-store-paths",
    },
    { query: "TS2307 pnpm workspaces", expectId: "ts2307-after-switching-to-pnpm-workspaces" },
  ];
}

export function slugifyTitle(title: string): string {
  return title
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join("-");
}

export async function runCalibration(options: { keepTemp?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "clanker-calibration-"));
  const backend = new LocalKnowledgeBackend({
    dbPath: join(directory, "knowledge.sqlite"),
    workspaceId: "calibration",
  });
  try {
    const fixtures = calibrationFixtures();
    for (const fixture of fixtures) {
      await backend.remember({
        kind: fixture.kind,
        title: fixture.title,
        summary: fixture.summary,
        content: fixture.content,
        sourceDigest: "sha256:calibration",
        repositoryId: fixture.repositoryId,
        scope: fixture.repositoryId ? "repository" : "workspace",
      });
    }
    let recallSum = 0;
    let mrrSum = 0;
    const perQuery: Array<{ query: string; expectId: string; rank: number | null }> = [];
    for (const calibration of calibrationQueries()) {
      const results = await backend.search({ query: calibration.query, limit: 10 });
      const rank = results.findIndex(
        (row) => slugifyTitle(row.title) === calibration.expectId,
      );
      const found = rank >= 0 ? rank + 1 : null;
      if (found !== null && found <= 3) recallSum += 1;
      if (found !== null) mrrSum += 1 / found;
      perQuery.push({ query: calibration.query, expectId: calibration.expectId, rank: found });
    }
    const total = calibrationQueries().length;
    return {
      queries: total,
      recallAt3: recallSum / total,
      mrr: mrrSum / total,
      perQuery,
    };
  } finally {
    backend.close();
    if (!options.keepTemp) rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && join(process.cwd(), process.argv[1]) === new URL(import.meta.url).pathname) {
  runCalibration().then((report) => {
    console.log(JSON.stringify(report, null, 2));
  });
}
