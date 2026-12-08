import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, test } from "vitest";

import {
  KNOWLEDGE_KINDS,
  KNOWLEDGE_LINK_TYPES,
  KNOWLEDGE_SOURCE_VALIDITIES,
  KNOWLEDGE_STATUSES,
  KNOWLEDGE_USE_OUTCOMES,
  knowledge,
  knowledgeConflict,
  knowledgeEvidence,
  knowledgeLink,
  knowledgeRevision,
  knowledgeUse,
} from "./knowledge";

describe("knowledge schema", () => {
  test("exposes the private envelope kinds and automatic lifecycle", () => {
    expect(KNOWLEDGE_KINDS).toEqual(["fix", "fact", "decision", "runbook", "entity"]);
    expect(KNOWLEDGE_STATUSES).toEqual([
      "provisional",
      "verified",
      "needs_revalidation",
      "disputed",
      "superseded",
      "reverted",
      "retracted",
      "legacy",
    ]);
    expect(KNOWLEDGE_SOURCE_VALIDITIES).toEqual(["unknown", "valid", "stale", "invalid"]);
    expect(KNOWLEDGE_USE_OUTCOMES).toEqual(["decisive", "partial", "ineffective"]);
  });

  test("uses append-only revision keys and typed link constraints", () => {
    const revisionConfig = getTableConfig(knowledgeRevision);
    const linkConfig = getTableConfig(knowledgeLink);

    expect(revisionConfig.indexes.map((index) => index.config.name)).toContain(
      "knowledge_revision_knowledge_revision_unique",
    );
    expect(revisionConfig.columns.some((column) => column.name === "created_at")).toBe(true);
    expect(revisionConfig.columns.some((column) => column.name === "updated_at")).toBe(false);
    expect(linkConfig.indexes.map((index) => index.config.name)).toContain("knowledge_link_unique");
    expect(KNOWLEDGE_LINK_TYPES).toContain("contradicts");
    expect(KNOWLEDGE_LINK_TYPES).toContain("supersedes");
  });

  test("keeps evidence and source metadata relationally scoped", () => {
    const envelopeConfig = getTableConfig(knowledge);
    const evidenceConfig = getTableConfig(knowledgeEvidence);
    const useConfig = getTableConfig(knowledgeUse);
    const conflictConfig = getTableConfig(knowledgeConflict);

    expect(envelopeConfig.columns.map((column) => column.name)).toEqual(
      expect.arrayContaining([
        "workspace_id",
        "origin_id",
        "scope",
        "repository_id",
        "source_digest",
        "source_validity",
        "deleted_at",
      ]),
    );
    expect(evidenceConfig.columns.map((column) => column.name)).toEqual(
      expect.arrayContaining(["knowledge_id", "revision_id", "workspace_id", "source_digest"]),
    );
    expect(evidenceConfig.foreignKeys).toHaveLength(4);
    expect(useConfig.columns.some((column) => column.name === "installation_id")).toBe(true);
    expect(useConfig.columns.some((column) => column.name === "outcome")).toBe(true);
    expect(conflictConfig.columns.some((column) => column.name === "incompatible")).toBe(true);
  });
});
