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

type SyncRow = { id: string; updatedAt: string };

/**
 * Exact semantics of the current knowledge.sync cursor predicate
 * (packages/api/src/routers/knowledge.ts): a row is on the next page only if
 * `(updatedAt, id)` is strictly after the cursor position.
 */
function isAfterCursor(row: SyncRow, cursor: SyncRow | null): boolean {
  if (!cursor) return true;
  if (row.updatedAt > cursor.updatedAt) return true;
  return row.updatedAt === cursor.updatedAt && row.id > cursor.id;
}

/** A page of the feed: rows after the cursor, ordered, limited. */
function syncPage(all: SyncRow[], cursor: SyncRow | null, limit: number): SyncRow[] {
  return all
    .filter((row) => isAfterCursor(row, cursor))
    .sort((a, b) =>
      a.updatedAt === b.updatedAt ? a.id.localeCompare(b.id) : a.updatedAt.localeCompare(b.updatedAt),
    )
    .slice(0, limit);
}

describe("knowledge sync defect reproductions", () => {
  test.fails(
    "REPRO cursor skip: a commit that lands after a page snapshot with an earlier statement timestamp is never delivered",
    () => {
      // Page 1 runs at 10:05 over the rows committed so far.
      const committedPage1: SyncRow[] = [
        { id: "row-a", updatedAt: "10:00" },
        { id: "row-b", updatedAt: "10:05" },
      ];
      const page1 = syncPage(committedPage1, null, 50);
      const cursor = page1.at(-1) ?? null;
      expect(page1).toHaveLength(2);

      // A transaction whose statement stamped `updated_at = 10:03` commits at
      // 10:06, after page 1's snapshot. Committed rows now include the
      // updated row-a.
      const committedNow: SyncRow[] = [
        { id: "row-a", updatedAt: "10:03" }, // updated after page 1
        { id: "row-b", updatedAt: "10:05" },
      ];

      // Page 2 with the cursor from page 1: row-a's new state sorts *before*
      // the cursor, so the update is skipped on this and every later page.
      const seen = new Set(
        [...page1, ...syncPage(committedNow, cursor, 50)].map((row) => `${row.id}@${row.updatedAt}`),
      );
      // Every committed state must eventually be delivered to the client.
      for (const row of committedNow) {
        expect(seen).toContain(`${row.id}@${row.updatedAt}`);
      }
    },
  );

  test.fails(
    "REPRO deleted-content leak: get returns full revision content and history for a deleted item",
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
      schema.knowledge.__name = "knowledge";
      schema.knowledgeRevision.__name = "knowledge_revision";
      schema.knowledgeEvidence.__name = "knowledge_evidence";
      schema.knowledgeLink.__name = "knowledge_link";

      const caller = createCaller({
        auth: null,
        db,
        session: null,
        apiKey: { id: "installation-a", referenceId: "user-a" },
        installationId: "installation-a",
        workspaceId: "workspace-a",
      } as never);

      // A deleted item must not serve content: NOT_FOUND (or a tombstone
      // without content), never the stored revisions.
      const result = await caller.knowledge.get({ id: "k-1" });
      expect(JSON.stringify(result)).not.toContain("content that was deleted");
    },
  );
});
