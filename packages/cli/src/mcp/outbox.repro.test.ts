import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { LocalKnowledgeBackend } from "./knowledge";

/**
 * Phase 0 defect reproduction for the knowledge outbox.
 *
 * This uses `test.fails`: the body asserts the *correct* behavior, which the
 * current code does not deliver yet. When a Phase 2 fix lands, flip the test
 * back to plain `test` — a green body under `test.fails` turns the suite red
 * as a reminder.
 */
describe("outbox defect reproductions", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });

  test.fails(
    "REPRO stale in_flight: an item orphaned by a crashed process is invisible to a second process sharing the same SQLite file",
    () => {
      const directory = mkdtempSync(join(tmpdir(), "clanker-outbox-repro-"));
      directories.push(directory);
      const dbPath = join(directory, "knowledge.sqlite");

      // Process B starts first and stays alive.
      const processB = new LocalKnowledgeBackend({ dbPath, workspaceId: "team-a" });
      // Process A starts, queues an operation, claims it (in_flight), then
      // crashes without resolving the claim. Only a *new* process resets
      // in_flight rows today, so B never sees this work again.
      const processA = new LocalKnowledgeBackend({ dbPath, workspaceId: "team-a" });
      const queueId = processA.queuePending(
        "remember",
        { originId: "op:1", title: "x" },
        { originId: "op:1" },
      );
      processA.markPending(queueId, "in_flight");
      processA.close(); // crash

      // Process B must be able to recover the orphaned claim: a stale
      // in_flight row is pending work, not a terminal state.
      const orphans = processB.listPending();
      expect(orphans).toHaveLength(1);
      expect(orphans[0]).toMatchObject({ id: queueId, status: "in_flight" });
      processB.close();
    },
  );
});
