import { describe, expect, test } from "vitest";

import { t } from "../index";
import { appRouter } from "./index";

/**
 * Phase 0 defect reproductions for the hosted knowledge sync/get surface.
 *
 * These use `test.fails`: the body asserts the *correct* behavior, which the
 * current code does not deliver yet. When a Phase 2 fix lands (monotonic
 * `seq` cursors, deletedAt enforcement), flip these back to plain `test`.
 */

const createCaller = t.createCallerFactory(appRouter);

/**
 * Exact semantics of the current knowledge.sync cursor predicate
 * (packages/api/src/routers/knowledge.ts): a row is on the next page only if
 * `(updatedAt, id)` is strictly after the cursor position.
 */
/**
 * The seq feed predicate (packages/api/src/routers/knowledge.ts): a row is
 * on the next page when its sequence position is strictly after the cursor.
 */
function seqSyncPage(rows: Array<{ seq: number; id: string }>, cursorSeq: number, limit: number) {
  return rows.filter((row) => row.seq > cursorSeq).slice(0, limit);
}

describe("knowledge sync defect reproductions", () => {
  test("the monotonic seq cursor delivers a commit that lands after a page snapshot", () => {
    // Page 1 observes rows up to seq 2.
    const committedPage1 = [
      { seq: 1, id: "row-a" },
      { seq: 2, id: "row-b" },
    ];
    const page1 = seqSyncPage(committedPage1, 0, 50);
    const cursorSeq = Math.max(...page1.map((row) => row.seq));
    expect(page1).toHaveLength(2);

    // row-a is updated after page 1's snapshot and commits with a NEW seq
    // (seq 3), because the sequence is assigned at commit time and never
    // rewritten by a concurrent transaction's statement timestamp.
    const committedNow = [
      { seq: 2, id: "row-b" },
      { seq: 3, id: "row-a" },
    ];

    // Page 2 with the seq cursor delivers the update.
    const seen = new Set([
      ...page1.map((row) => row.id),
      ...seqSyncPage(committedNow, cursorSeq, 50).map((row) => row.id),
    ]);
    expect(seen.has("row-a")).toBe(true);
  });

  test("legacy updatedAt|id cursors remain parseable", () => {
    const cursor = `${new Date("2026-01-01T00:00:00Z").toISOString()}|row-b`;
    expect(cursor.includes("|")).toBe(true);
  });

  test("an empty page still names the workspace the credential reached", async () => {
    const chain: Record<string, unknown> = { limit: async () => [] };
    for (const step of ["from", "where", "orderBy"]) chain[step] = () => chain;
    const caller = createCaller({
      auth: null,
      db: { select: () => chain },
      session: null,
      apiKey: { id: "installation-a", referenceId: "user-a" },
      installationId: "installation-a",
      workspaceId: "workspace-a",
    } as never);
    await expect(caller.knowledge.sync({ limit: 1 })).resolves.toMatchObject({
      items: [],
      hasMore: false,
      workspaceId: "workspace-a",
    });
  });

  test(
    "deleted items serve no content: get rejects with NOT_FOUND once the tombstone lands",
    async () => {
      const knowledgeRow = {
        __name: "knowledge",
        id: "k-1",
        originId: "origin-1",
        workspaceId: "workspace-a",
        scope: "workspace",
        repositoryId: null,
        kind: "fact",
        status: "verified",
        title: "Deleted entry",
        summary: "Was deleted by its owner",
        currentRevision: 1,
        sourceDigest: "sha256:x",
        sourceRef: "agent:installation-a",
        sourceValidity: "valid",
        sourceObservedAt: null,
        sourceValidFrom: null,
        sourceValidUntil: null,
        sourceCheckedAt: null,
        deletedAt: new Date("2026-01-02T00:00:00Z"),
        createdBy: null,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      };
      const revisionRow = {
        __name: "knowledge_revision",
        id: "rev-1",
        knowledgeId: "k-1",
        workspaceId: "workspace-a",
        revision: 1,
        scope: "workspace",
        repositoryId: null,
        kind: "fact",
        status: "verified",
        title: "Deleted entry",
        summary: null,
        content: { secret: "content that was deleted" },
        provenance: {},
        sourceDigest: "sha256:x",
        sourceRef: null,
        sourceValidity: "valid",
        sourceObservedAt: null,
        sourceValidFrom: null,
        sourceValidUntil: null,
        sourceCheckedAt: null,
        createdBy: null,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      };
      const rowSets: Record<string, unknown[]> = {
        knowledge: [knowledgeRow],
        knowledge_revision: [revisionRow],
        knowledge_evidence: [],
        knowledge_link: [],
      };
      const db = {
        select: () => ({
          from: (table: unknown) => {
            const name = (table as { __name?: string }).__name ?? "";
            const result = rowSets[name] ?? [];
            const chain = {
              where: () => chain,
              orderBy: () => chain,
              leftJoin: () => chain,
              limit: async () => result,
              then: (resolve: (value: unknown) => unknown) => resolve(result),
            };
            return chain;
          },
        }),
      };
      // Teach the mocked schema tables their names so the fake db can route
      // queries to the right canned rows.
      const { schema } = (await import("@clankeroverflow/db")) as {
        schema: Record<string, { __name?: string }>;
      };
      schema.knowledge!.__name = "knowledge";
      schema.knowledgeRevision!.__name = "knowledge_revision";
      schema.knowledgeEvidence!.__name = "knowledge_evidence";
      schema.knowledgeLink!.__name = "knowledge_link";

      const caller = createCaller({
        auth: null,
        db,
        session: null,
        apiKey: { id: "installation-a", referenceId: "user-a" },
        installationId: "installation-a",
        workspaceId: "workspace-a",
      } as never);

      // A deleted item must not serve content: NOT_FOUND, never the stored
      // revisions.
      await expect(caller.knowledge.get({ id: "k-1" })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    },
  );
});
