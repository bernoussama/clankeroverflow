import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { excerptDigest } from "@clankeroverflow/memory-core";

import { LocalKnowledgeBackend } from "./knowledge";

describe("evidence ledger and collector", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });

  function backend() {
    const directory = mkdtempSync(join(tmpdir(), "clanker-ledger-"));
    directories.push(directory);
    return new LocalKnowledgeBackend({
      dbPath: join(directory, "knowledge.sqlite"),
      workspaceId: "team-a",
      installationId: "agent-a",
    });
  }

  test("records collector-computed digests for adapter events", () => {
    const local = backend();
    const event = local.ledger.record({
      adapter: "codex",
      sessionId: "session-1",
      turn: 4,
      eventType: "command",
      repositoryId: "repo-a",
      sourceRef: "shell:pnpm test",
      excerpt: "EADDRINUSE: address already in use 127.0.0.1:8080",
      exitStatus: "1",
    });
    expect(event.id).toMatch(/^evt_/);
    expect(event.excerptDigest ?? null).toBeNull(); // digest is computed, not stored on the event
    const stored = local.ledger.get(event.id);
    expect(stored).toBeDefined();
    expect(excerptDigest(stored!.excerpt)).toMatch(/^sha256:[0-9a-f]{64}$/);
    local.close();
  });

  test("resolve accepts same-session evidence and rejects everything else", () => {
    const local = backend();
    const event = local.ledger.record({
      adapter: "codex",
      sessionId: "session-1",
      turn: null,
      eventType: "command",
      sourceRef: "shell:pnpm test",
      excerpt: "sample output",
    });

    const resolved = local.ledger.resolve([event.id], "session-1");
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ evidenceId: event.id, truncated: false });

    expect(() => local.ledger.resolve(["evt_missing000"], "session-1")).toThrow(/Unknown evidence/);
    expect(() => local.ledger.resolve([event.id], "session-2")).toThrow(/another session/);
    local.close();
  });

  test("captures referencing evidence store the collector digest and reject fabricated ones", async () => {
    const local = backend();
    const event = local.ledger.record({
      adapter: "codex",
      sessionId: "session-1",
      eventType: "command",
      sourceRef: "shell:node test.mjs",
      excerpt: "verification passed",
    });
    const claimed = excerptDigest("verification passed");

    // A candidate that references the evidence may carry the matching digest.
    const remembered = await local.remember({
      kind: "fact",
      title: "Tests gate on the ledger",
      content: { ok: true },
      sourceDigest: claimed,
      evidenceRefs: [event.id],
      sessionId: "session-1",
    });
    expect(remembered.status).toBe("provisional");
    const detail = await local.get(remembered.id);
    expect(detail.item.sourceDigest).toBe(claimed);
    // The referenced evidence ids persist with the revision provenance.
    const provenance = detail.revision.provenance as { evidence?: Array<{ id: string }> };
    expect(provenance.evidence?.map((entry) => entry.id)).toEqual([event.id]);

    // A candidate whose claimed digest contradicts the evidence is rejected.
    await expect(
      local.remember({
        kind: "fact",
        title: "Forged digest",
        content: {},
        sourceDigest: "sha256:forged",
        evidenceRefs: [event.id],
        sessionId: "session-1",
      }),
    ).rejects.toThrow(/contradicts collected evidence/);

    // Unknown evidence references are rejected outright.
    await expect(
      local.remember({
        kind: "fact",
        title: "Unknown evidence",
        content: {},
        sourceDigest: "sha256:x",
        evidenceRefs: ["evt_does_not_exist"],
        sessionId: "session-1",
      }),
    ).rejects.toThrow(/Unknown evidence/);
    local.close();
  });

  test("purges expired unreferenced evidence and retains referenced evidence", async () => {
    const local = backend();
    const event = local.ledger.record({
      adapter: "codex",
      sessionId: "session-1",
      eventType: "command",
      sourceRef: "shell:x",
      excerpt: "referenced output",
    });
    await local.remember({
      kind: "fact",
      title: "Keeps its evidence",
      content: {},
      sourceDigest: excerptDigest("referenced output"),
      evidenceRefs: [event.id],
      sessionId: "session-1",
    });
    const orphan = local.ledger.record({
      adapter: "codex",
      sessionId: "session-1",
      eventType: "command",
      sourceRef: "shell:y",
      excerpt: "orphan output",
    });

    // Age both past the retention window and purge: the referenced one stays.
    const db = local as unknown as {
      db: { prepare(sql: string): { run(...args: unknown[]): unknown } };
    };
    db.db
      .prepare("UPDATE evidence_ledger SET created_at = ? WHERE id = ? OR id = ?")
      .run("2020-01-01T00:00:00Z", event.id, orphan.id);
    const purged = local.ledger.purgeExpired(new Date());
    expect(purged).toBe(1);
    expect(local.ledger.get(event.id)).toBeDefined();
    expect(local.ledger.get(orphan.id)).toBeUndefined();
    local.close();
  });
});
