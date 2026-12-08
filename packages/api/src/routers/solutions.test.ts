import { beforeEach, describe, expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL as NodeURL } from "node:url";

import { getDb } from "@clankeroverflow/db";

import { t } from "../index";
import { resetRateLimits } from "../rate-limit";
import { appRouter } from "./index";

const createCaller = t.createCallerFactory(appRouter);
const db = getDb();
const solutionsSource = readFileSync(
  fileURLToPath(new NodeURL("./solutions.ts", import.meta.url)),
  "utf8",
);

function selectChain(result: unknown[]) {
  const chain: any = {};
  chain.from = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.orderBy = vi.fn(() => chain);
  chain.limit = vi.fn(() => result);
  chain.then = (resolve: (value: unknown) => unknown) => resolve(result);
  return chain;
}

const apiKey = { id: "installation-a", referenceId: "user-a" };

function caller(overrides: Record<string, unknown> = {}) {
  return createCaller({
    auth: null as any,
    db,
    session: null,
    apiKey,
    installationId: apiKey.id,
    workspaceId: "workspace-a",
    ...overrides,
  } as any);
}

function anonymousCaller() {
  return createCaller({
    auth: null as any,
    db,
    session: null,
    apiKey: null,
    installationId: null,
    workspaceId: "workspace-a",
  } as any);
}

describe("solutionsRouter", () => {
  beforeEach(() => {
    resetRateLimits();
    vi.mocked(db.execute).mockReset();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReset();
    vi.mocked(db.update).mockReset();
    vi.mocked(db.delete).mockReset();
    vi.mocked(db.insert).mockImplementation(
      () =>
        ({
          values: vi.fn(() => Promise.resolve(undefined)),
        }) as any,
    );
    vi.mocked(db.update).mockImplementation(
      () =>
        ({
          set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve(undefined)) })),
        }) as any,
    );
  });

  test("does not leave team search or writes anonymous", async () => {
    await expect(anonymousCaller().solutions.search({ query: "sqlite" })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await expect(
      anonymousCaller().solutions.learn({
        problem: "A reusable problem",
        rootCause: "A reusable cause",
        solution: "Apply the fix",
        verification: "The focused check passes",
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  test("keeps low-level log_solution local-only", async () => {
    await expect(
      caller().solutions.log({ problem: "A problem", solution: "A fix" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("local-only"),
    });
    expect(db.insert).not.toHaveBeenCalled();
  });

  test("searches only the authenticated workspace and returns whyMatched", async () => {
    vi.mocked(db.execute).mockResolvedValueOnce({
      rows: [
        {
          id: "solution-1",
          workspaceId: "workspace-a",
          scope: "workspace",
          status: "verified",
          incompatible: false,
          problem: "SQLite WAL grows",
          solution: "Checkpoint the WAL",
          score: 0,
          whyMatched: "keyword exact match",
        },
      ],
    } as any);

    const result = await caller().solutions.search({ query: "sqlite WAL", limit: 1 });

    expect(result).toHaveLength(1);
    expect(result[0]?.whyMatched).toBe("keyword exact match");
    expect(solutionsSource).toContain("workspaceId: ctx.workspaceId");
  });

  test("learn stores provisional content and an append-only revision", async () => {
    const result = await caller().solutions.learn({
      problem: "A reusable problem",
      rootCause: "The cache key is stale",
      solution: "Invalidate the exact cache key",
      verification: "The focused test passes",
      tags: ["cache", "typescript"],
      confidence: "high",
      repositoryId: "owner/repo",
      scope: "repository",
      episodeEvidenceIds: ["episode-1"],
    });

    expect(result.status).toBe("provisional");
    expect(result.workspaceId).toBe("workspace-a");
    expect(db.insert).toHaveBeenCalledTimes(2);
    expect((db.insert as any).mock.results[0]?.value.values).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "workspace-a",
        scope: "repository",
        repositoryId: "owner/repo",
        status: "provisional",
        installationId: "installation-a",
        confidence: "high",
      }),
    );
    expect((db.insert as any).mock.results[1]?.value.values).toHaveBeenCalledWith(
      expect.objectContaining({ revision: 1, solutionId: result.id }),
    );
  });

  test("a decisive use cannot self-promote and needs linked evidence", async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(
        () =>
          selectChain([
            {
              id: "solution-1",
              workspaceId: "workspace-a",
              status: "provisional",
              installationId: "installation-a",
            },
          ]) as any,
      )
      .mockImplementationOnce(() => selectChain([]) as any);

    const result = await caller().solutions.recordUse({
      solutionId: "solution-1",
      episodeId: "episode-1",
      outcome: "decisive",
      verificationEvidence: "The check passes",
      verificationLevel: "high",
    });

    expect(result.promoted).toBe(false);
    expect(db.update).not.toHaveBeenCalled();
  });

  test("a decisive verified use from another installation promotes provisional", async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(
        () =>
          selectChain([
            {
              id: "solution-1",
              workspaceId: "workspace-a",
              status: "provisional",
              installationId: "installation-a",
            },
          ]) as any,
      )
      .mockImplementationOnce(
        () => selectChain([{ installationId: "installation-b", outcome: "decisive" }]) as any,
      );

    const result = await caller({
      apiKey: { id: "installation-b", referenceId: "user-b" },
      installationId: "installation-b",
    }).solutions.recordUse({
      solutionId: "solution-1",
      episodeId: "episode-2",
      outcome: "decisive",
      verificationEvidence: { ids: ["check-1"] },
      verificationLevel: "medium",
    });

    expect(result.promoted).toBe(true);
    expect(result.status).toBe("verified");
    expect(result.reuseRecommendation).toMatchObject({
      decision: "reuse",
      context: { outcome: "decisive", episodeId: "episode-2" },
    });
    expect(db.update).toHaveBeenCalled();
  });

  test("two ineffective uses from distinct installations require revalidation", async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(
        () =>
          selectChain([
            {
              id: "solution-1",
              workspaceId: "workspace-a",
              status: "provisional",
              installationId: "installation-a",
            },
          ]) as any,
      )
      .mockImplementationOnce(
        () =>
          selectChain([
            { installationId: "installation-a", outcome: "ineffective" },
            { installationId: "installation-b", outcome: "ineffective" },
          ]) as any,
      );

    const result = await caller().solutions.recordUse({
      solutionId: "solution-1",
      episodeId: "episode-3",
      outcome: "ineffective",
      verificationEvidence: "The reproduction still fails",
      verificationLevel: "medium",
    });

    expect(result.needsRevalidation).toBe(true);
    expect(result.status).toBe("needs_revalidation");
  });

  test("conflicts append evidence and hide the disputed solution", async () => {
    vi.mocked(db.select).mockImplementationOnce(() => selectChain([{ id: "solution-1" }]) as any);

    const result = await caller().solutions.reportConflict({
      solutionId: "solution-1",
      episodeId: "episode-4",
      conflictSummary: "The fix is incompatible with this runtime",
      evidence: { ids: ["check-2"] },
      incompatible: false,
    });

    expect(result.status).toBe("disputed");
    expect(result.quarantined).toBe(true);
    expect(result.incompatible).toBe(true);
    expect(db.insert).toHaveBeenCalledTimes(1);
    expect(db.update).toHaveBeenCalled();
    expect((db.update as any).mock.results[0]?.value.set).toHaveBeenCalledWith(
      expect.objectContaining({ status: "disputed", incompatible: true }),
    );
  });

  test("dismisses only the current episode without reverting team status", async () => {
    vi.mocked(db.select).mockImplementationOnce(
      () => selectChain([{ id: "solution-1", status: "verified" }]) as any,
    );

    const result = await caller().solutions.dismiss({
      solutionId: "solution-1",
      episodeId: "episode-dismissed",
      reason: "Not applicable to this episode",
    });

    expect(result).toMatchObject({
      solutionId: "solution-1",
      episodeId: "episode-dismissed",
      status: "verified",
      dismissed: true,
    });
    expect(db.update).not.toHaveBeenCalled();
  });

  test("central validation rejects secrets, absolute paths, endpoints, PII, and controls", async () => {
    const invalidValues = [
      "-----BEGIN PRIVATE KEY-----",
      "/home/user/private.txt",
      "https://api.production.example.com/fix",
      "customer email: person@example.com",
      "bad\u0001text",
    ];
    for (const value of invalidValues) {
      await expect(
        caller().solutions.learn({
          problem: "A reusable problem",
          rootCause: "A reusable cause",
          solution: value,
          verification: "The focused check passes",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });

  test("central validation allows environment names and repository-relative paths", async () => {
    await expect(
      caller().solutions.learn({
        problem: "The cache under $CACHE_DIR is stale",
        rootCause: "packages/cli uses an old cache key",
        solution: "Invalidate the key in packages/cli/src/cache.ts",
        verification: "The focused cache test passes",
      }),
    ).resolves.toMatchObject({ status: "provisional" });
  });

  test("the router uses protected workspace procedures and never blind-promotes from retrieval", () => {
    expect(solutionsSource).toContain("workspaceProcedure");
    expect(solutionsSource).toContain("agentProcedure");
    expect(solutionsSource).toContain('status: "provisional"');
    expect(solutionsSource).not.toContain('status: "verified" as const');
  });
});
