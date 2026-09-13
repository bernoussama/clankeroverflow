import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { LocalKnowledgeBackend } from "./knowledge";

/**
 * Phase 0 reproduced the stale in_flight defect; Phase 2 fixed it: any
 * process sharing the SQLite file reclaims an in_flight claim older than
 * the stale timeout, so work orphaned by a crashed process is retried
 * without waiting for a restart.
 */
describe("outbox stale in_flight recovery", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });

  test("a live second process reclaims an item orphaned by a crashed process", () => {
    const directory = mkdtempSync(join(tmpdir(), "clanker-outbox-recovery-"));
    directories.push(directory);
    const dbPath = join(directory, "knowledge.sqlite");

    // Process B starts first and stays alive, with claims going stale
    // immediately (test-scale timeout).
    const processB = new LocalKnowledgeBackend({
      dbPath,
      workspaceId: "team-a",
      staleInFlightMs: 0,
    });
    // Process A queues an operation, claims it (in_flight), then crashes.
    const processA = new LocalKnowledgeBackend({ dbPath, workspaceId: "team-a" });
    const queueId = processA.queuePending(
      "remember",
      { originId: "op:1", title: "x" },
      { originId: "op:1" },
    );
    processA.markPending(queueId, "in_flight");
    processA.close(); // crash

    // B sees the orphaned claim as pending work again.
    const reclaimed = processB.listPending();
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0]).toMatchObject({ id: queueId, status: "pending" });
    processB.close();
  });

  test("claims newer than the stale timeout are left alone", () => {
    const directory = mkdtempSync(join(tmpdir(), "clanker-outbox-recovery-"));
    directories.push(directory);
    const dbPath = join(directory, "knowledge.sqlite");

    const processB = new LocalKnowledgeBackend({ dbPath, workspaceId: "team-a" });
    const processA = new LocalKnowledgeBackend({ dbPath, workspaceId: "team-a" });
    const queueId = processA.queuePending(
      "remember",
      { originId: "op:2", title: "x" },
      { originId: "op:2" },
    );
    processA.markPending(queueId, "in_flight");
    processA.close();

    // With the default 60s timeout a fresh claim is still in flight; B must
    // not double-publish work another process may be running right now.
    expect(processB.listPending()).toEqual([]);
    processB.close();
  });
});
