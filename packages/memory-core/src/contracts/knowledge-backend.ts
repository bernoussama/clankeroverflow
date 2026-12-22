import { strict as assert } from "node:assert";

/**
 * Backend contract (plan §3.1): the behavioral agreement every knowledge
 * backend must satisfy — SQLite and Postgres today. Runner-agnostic: the
 * suite throws on the first violated expectation, so any test file can wrap
 * its adapter and host the run.
 */

export type ContractRememberInput = {
  kind: "fact" | "decision" | "runbook" | "entity";
  title: string;
  content: unknown;
  sourceDigest: string;
  originId?: string;
  operationId?: string;
  repositoryId?: string;
  scope?: "workspace" | "repository";
  expectedRevision?: number;
  reviseId?: string;
  incompatible?: boolean;
};

export type ContractRecommendation = "supported" | "candidate" | "blocked" | "reuse" | "abstain";

export type KnowledgeContractAdapter = {
  remember(input: ContractRememberInput): Promise<{ id: string; revision: number }>;
  revise(
    input: ContractRememberInput & { reviseId: string },
  ): Promise<{ id: string; revision: number }>;
  retract(id: string): Promise<void>;
  remove(id: string): Promise<void>;
  search(query: string, options?: { repositoryId?: string }): Promise<Array<{ id: string }>>;
  /** Resolve an item's current status, or null when it is gone. */
  getStatus(id: string): Promise<string | null>;
  /** The rendered reuse recommendation for the item's current state. */
  getRecommendation(id: string): Promise<ContractRecommendation | null>;
};

export async function runKnowledgeBackendContract(
  adapter: KnowledgeContractAdapter,
): Promise<void> {
  // --- capture is queryable immediately -----------------------------------
  const item = await adapter.remember({
    kind: "fact",
    title: "Contract: runner readiness endpoint",
    content: { endpoint: "/health" },
    sourceDigest: "sha256:contract-1",
    originId: "contract-origin-1",
  });
  assert.equal(item.revision, 1);
  const hits = await adapter.search("contract runner readiness");
  assert.ok(
    hits.some((row) => row.id === item.id),
    "a captured item must be retrievable by its own terms",
  );
  // Reordered terms must retrieve the item through the fused lists, not
  // merely recency.
  const reordered = await adapter.search("readiness runner contract");
  assert.equal(reordered[0]?.id, item.id, "a reordered query must rank the matching item first");

  // --- concurrent-style revision requires the current revision ------------
  const revised = await adapter.revise({
    reviseId: item.id,
    kind: "fact",
    title: "Contract: runner readiness endpoint",
    content: { endpoint: "/healthz" },
    sourceDigest: "sha256:contract-2",
  });
  assert.equal(revised.revision, 2);
  await assert.rejects(
    adapter.revise({
      reviseId: item.id,
      kind: "fact",
      title: "Stale write",
      content: {},
      sourceDigest: "sha256:contract-3",
      expectedRevision: 1,
    }),
    /stale|conflict/i,
    "a stale expectedRevision must conflict",
  );

  // --- operation idempotency ----------------------------------------------
  const opInput = {
    kind: "fact" as const,
    title: "Contract: idempotent capture",
    content: {},
    sourceDigest: "sha256:contract-op",
    originId: "contract-origin-op",
    operationId: "contract-op-0001",
  };
  const firstOp = await adapter.remember(opInput);
  const replay = await adapter.remember(opInput);
  assert.equal(replay.id, firstOp.id, "identical replay must resolve to the original item");
  await assert.rejects(
    adapter.revise({
      reviseId: firstOp.id,
      kind: "fact",
      title: "Different content, same operation",
      content: {},
      sourceDigest: "sha256:contract-op-2",
      operationId: "contract-op-0001",
    }),
    /already used|conflict/i,
    "the same operation ID with different content must conflict",
  );

  // --- repository scoping is a retrieval boundary --------------------------
  const repoItem = await adapter.remember({
    kind: "runbook",
    title: "Contract: repo-scoped drain procedure",
    content: {},
    sourceDigest: "sha256:contract-repo",
    scope: "repository",
    repositoryId: "contract-repo-a",
  });
  const scopedHits = await adapter.search("contract repo-scoped drain", {
    repositoryId: "contract-repo-other",
  });
  assert.ok(
    !scopedHits.some((row) => row.id === repoItem.id),
    "a repository-scoped item must not surface for another repository",
  );

  // --- explicit incompatibility blocks reuse without quarantining ----------
  const incompatibleItem = await adapter.remember({
    kind: "fact",
    title: "Contract: platform-specific workaround",
    content: { platform: "win32" },
    sourceDigest: "sha256:contract-incompatible",
    incompatible: true,
  });
  const incompatibleHits = await adapter.search("contract platform-specific workaround");
  assert.ok(
    incompatibleHits.some((row) => row.id === incompatibleItem.id),
    "an incompatible item is still findable, only blocked",
  );
  const recommendation = await adapter.getRecommendation(incompatibleItem.id);
  assert.ok(
    recommendation === "blocked" || recommendation === "abstain",
    `explicit incompatibility must block reuse (got ${recommendation})`,
  );

  // --- retract hides from retrieval, keeps the item ------------------------
  const retracted = await adapter.remember({
    kind: "decision",
    title: "Contract: retractable decision",
    content: {},
    sourceDigest: "sha256:contract-retract",
  });
  await adapter.retract(retracted.id);
  const afterRetract = await adapter.search("contract retractable decision");
  assert.ok(
    !afterRetract.some((row) => row.id === retracted.id),
    "retraction must hide an item from retrieval",
  );
  assert.equal(await adapter.getStatus(retracted.id), "retracted");
  await assert.rejects(
    adapter.revise({
      reviseId: retracted.id,
      kind: "decision",
      title: "Contract: retractable decision, edited late",
      content: {},
      sourceDigest: "sha256:contract-retract-late",
    }),
    "a late revision must not bring a retracted item back",
  );
  assert.equal(await adapter.getStatus(retracted.id), "retracted");

  // --- delete leaves no retrievable content -------------------------------
  const deleted = await adapter.remember({
    kind: "fact",
    title: "Contract: deletable secret-sauce body",
    content: { body: "must disappear" },
    sourceDigest: "sha256:contract-delete",
  });
  await adapter.remove(deleted.id);
  const afterDelete = await adapter.search("contract deletable secret-sauce");
  assert.ok(!afterDelete.some((row) => row.id === deleted.id));
  assert.equal(await adapter.getStatus(deleted.id), null, "a deleted tombstone serves nothing");
}
