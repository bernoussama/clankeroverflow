import { describe, expect, test } from "vitest";

import { t } from "../index";
import { appRouter } from "./index";

/**
 * Operation idempotency on hosted knowledge mutations (plan §3.11): the same
 * operation ID with an identical payload replays the stored result; the same
 * ID with different content conflicts; a new ID processes normally.
 */

const createCaller = t.createCallerFactory(appRouter);

type Row = Record<string, unknown>;

function fakeDb() {
  const operations: Array<Record<string, unknown>> = [];
  const inserts: Array<{ table: string; values: unknown }> = [];
  const state: { operationIdFilter?: string } = { operationIdFilter: undefined };

  function chainFor(table: string, rows: Row[]) {
    const chain = {
      where: () => chain,
      orderBy: () => chain,
      leftJoin: () => chain,
      limit: async () => {
        if (table !== "knowledge_operation") return rows;
        // The router looks an operation up by (operationId, workspace);
        // emulate that with the filter the test pins for the next call.
        return operations
          .filter((row) => row.operationId === state.operationIdFilter)
          .map((row) => ({ hash: row.payloadHash, result: row.resultJson }));
      },
      then: (resolve: (value: unknown) => unknown) => resolve(rows),
    };
    return chain;
  }

  function insertChain(table: string) {
    const chain = {
      values: async (values: unknown) => {
        inserts.push({ table, values });
        if (table === "knowledge_operation") {
          operations.push(values as Record<string, unknown>);
        }
        return { id: "generated" };
      },
      then: (resolve: (value: unknown) => unknown) => resolve(undefined),
    };
    return chain;
  }

  const db = {
    select: () => ({
      from: (table: unknown) => {
        const name = (table as { __name?: string }).__name ?? "";
        const rows = name === "knowledge_operation" ? [] : [];
        return chainFor(name, rows);
      },
    }),
    insert: (table: unknown) => insertChain((table as { __name?: string }).__name ?? "unknown"),
    update: () => {
      const chain = {
        set: () => chain,
        where: async () => [{}],
        returning: async () => [{}],
        then: (resolve: (value: unknown) => unknown) => resolve([{}]),
      };
      return chain;
    },
    transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        insert: (table: unknown) => insertChain((table as { __name?: string }).__name ?? "unknown"),
        update: () => {
          const chain = {
            set: () => chain,
            where: async () => [{}],
            then: (resolve: (value: unknown) => unknown) => resolve([{}]),
          };
          return chain;
        },
      }),
    execute: async () => undefined,
  };

  return { db, operations, inserts, state };
}

function tagSchema(names: Record<string, string>) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return import("@clankeroverflow/db").then(({ schema }) => {
    for (const [key, name] of Object.entries(names)) {
      (schema as unknown as Record<string, { __name?: string }>)[key]!.__name = name;
    }
  });
}

const rememberInput = {
  kind: "fact" as const,
  title: "Runner caches pnpm store",
  content: { claim: "warm store" },
  sourceDigest: "sha256:abc",
  operationId: "op_remember_0001",
};

describe("knowledge operation idempotency", () => {
  test("the same operation ID and payload replays the stored result", async () => {
    await tagSchema({
      knowledge: "knowledge",
      knowledgeRevision: "knowledge_revision",
      knowledgeEvidence: "knowledge_evidence",
      knowledgeOperation: "knowledge_operation",
    });
    const { db, operations, state } = fakeDb();
    const caller = createCaller({
      auth: null,
      db,
      session: null,
      apiKey: { id: "installation-a", referenceId: "user-a" },
      installationId: "installation-a",
      workspaceId: "workspace-a",
    } as never);

    state.operationIdFilter = "op_remember_0001";
    const first = await caller.knowledge.remember(rememberInput);
    const replay = await caller.knowledge.remember(rememberInput);
    expect(replay).toEqual(first);
    // exactly one operation record, one processed execution
    expect(operations).toHaveLength(1);
  });

  test("the same operation ID with different content conflicts", async () => {
    await tagSchema({
      knowledge: "knowledge",
      knowledgeRevision: "knowledge_revision",
      knowledgeEvidence: "knowledge_evidence",
      knowledgeOperation: "knowledge_operation",
    });
    const { db, operations, state } = fakeDb();
    const caller = createCaller({
      auth: null,
      db,
      session: null,
      apiKey: { id: "installation-a", referenceId: "user-a" },
      installationId: "installation-a",
      workspaceId: "workspace-a",
    } as never);

    state.operationIdFilter = "op_remember_0001";
    await caller.knowledge.remember(rememberInput);
    await expect(
      caller.knowledge.remember({ ...rememberInput, title: "Changed title" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(operations).toHaveLength(1);
  });

  test("different operation IDs process independently", async () => {
    await tagSchema({
      knowledge: "knowledge",
      knowledgeRevision: "knowledge_revision",
      knowledgeEvidence: "knowledge_evidence",
      knowledgeOperation: "knowledge_operation",
    });
    const { db, operations, state } = fakeDb();
    const caller = createCaller({
      auth: null,
      db,
      session: null,
      apiKey: { id: "installation-a", referenceId: "user-a" },
      installationId: "installation-a",
      workspaceId: "workspace-a",
    } as never);

    state.operationIdFilter = "op_remember_0001";
    await caller.knowledge.remember(rememberInput);
    state.operationIdFilter = "op_remember_0002";
    await caller.knowledge.remember({ ...rememberInput, operationId: "op_remember_0002" });
    expect(operations).toHaveLength(2);
  });

  test("code anchors are stored with the note, validated, and do not decide replays", async () => {
    await tagSchema({
      knowledge: "knowledge",
      knowledgeRevision: "knowledge_revision",
      knowledgeEvidence: "knowledge_evidence",
      knowledgeOperation: "knowledge_operation",
    });
    const { db, operations, inserts, state } = fakeDb();
    const caller = createCaller({
      auth: null,
      db,
      session: null,
      apiKey: { id: "installation-a", referenceId: "user-a" },
      installationId: "installation-a",
      workspaceId: "workspace-a",
    } as never);
    const anchor = (sha: string) => ({
      repo: "github.com/acme/app",
      path: "src/db.ts",
      sha256: sha.repeat(64),
    });

    state.operationIdFilter = "op_remember_0001";
    const first = await caller.knowledge.remember({ ...rememberInput, codeAnchors: [anchor("a")] });
    const stored = inserts.find((entry) => entry.table === "knowledge")!.values as Record<
      string,
      unknown
    >;
    expect(stored.codeAnchors).toEqual([anchor("a")]);
    // A retry after the file moved on hashes differently; it is still the same operation.
    await expect(
      caller.knowledge.remember({ ...rememberInput, codeAnchors: [anchor("b")] }),
    ).resolves.toEqual(first);
    expect(operations).toHaveLength(1);

    await expect(
      caller.knowledge.remember({
        ...rememberInput,
        operationId: "op_remember_0003",
        codeAnchors: [{ ...anchor("a"), path: "/home/me/app/src/db.ts" }],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
