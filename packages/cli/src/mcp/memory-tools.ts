import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { homedir } from "node:os";

import { getFromLayers, openExistingPersonalBackend, searchLayers } from "../memory/layers";
import { repoKey } from "../sessions/repo-key";
import { anchorFiles, MAX_CODE_ANCHORS } from "./code-anchors";
import type { KnowledgeBackend, KnowledgeKind } from "./knowledge";
import { KNOWLEDGE_KINDS, KNOWLEDGE_SCOPES, KNOWLEDGE_SOURCE_VALIDITIES } from "./knowledge";

/**
 * The agent-facing memory surface (plan §3.7): six tools that retire the
 * `*_knowledge` generation. Promotion of personal notes is deliberately not a
 * tool; it is CLI-only (`clanker memory promote`). `record_memory_outcome` folds applied-use,
 * conflict, and (for migrated solutions) dismissal signals into one
 * outcome record.
 */

const FILES = z
  .array(z.string().trim().min(1).max(1_000))
  .max(MAX_CODE_ANCHORS)
  .optional()
  .describe(
    "Files the fix changed or depends on, inside the current git checkout (absolute or relative to the project). Stored and synced as repository identity, repo-relative path and content hash. Once a file changes in a checkout of the same repository, the memory is flagged codeChanged there, ranks lower and leaves session-start notes. On revise, replaces the previous files; [] clears them.",
  );

type Logger = { error(message: string, meta?: unknown): void };

export type MemoryToolsDeps = {
  server: McpServer;
  knowledgeBackend: KnowledgeBackend;
  knowledgeBackendForSource: (source: "configured" | "local" | "remote") => {
    backend: KnowledgeBackend;
  };
  /** Home directory holding the personal store; defaults to $HOME. */
  home?: string;
  /** Sessions repo key personal notes are limited to; defaults to repoKey(process.cwd()). */
  personalRepo?: string | null;
  logger: Logger;
  sanitizeForLog: (value: unknown, field?: string) => string;
};

const SOURCE = { source: z.enum(["local", "remote", "configured"]).default("configured") };
const EVIDENCE_REF = z.string().trim().min(8).max(200);

export function registerMemoryTools(deps: MemoryToolsDeps) {
  const { server, knowledgeBackend, knowledgeBackendForSource, logger, sanitizeForLog } = deps;
  const home = () => deps.home ?? process.env.HOME ?? homedir();
  let cachedRepo: string | null | undefined = deps.personalRepo;
  const personalRepo = () =>
    cachedRepo === undefined ? (cachedRepo = repoKey(process.cwd())) : cachedRepo;

  /**
   * Revision of each memory this session last read. It is the default for
   * expected_revision, so an edit based on text someone replaced since is
   * refused instead of silently overwriting theirs.
   */
  const shown = new Map<string, number>();

  const withBackend = async <T>(
    source: "configured" | "local" | "remote",
    work: (backend: KnowledgeBackend) => Promise<T>,
  ): Promise<T> => {
    const selected = knowledgeBackendForSource(source);
    try {
      return await work(selected.backend);
    } finally {
      if (selected.backend !== knowledgeBackend) await selected.backend.close();
    }
  };

  server.registerTool(
    "remember_memory",
    {
      description:
        "Remember one private memory (fix, fact, or decision). New entries are provisional until independent decisive use verifies them. Reference ledger evidence IDs; digests are computed by the collector.",
      inputSchema: z.object({
        origin_id: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe("Stable client key for idempotent capture"),
        operation_id: z.string().trim().min(8).max(200).optional(),
        kind: z.enum(KNOWLEDGE_KINDS),
        title: z.string().trim().min(1).max(500),
        summary: z.string().trim().max(20_000).optional(),
        content: z.unknown(),
        provenance: z.record(z.string(), z.unknown()).default({}),
        source_digest: z.string().trim().min(1).max(512),
        source_ref: z.string().trim().max(2_000).optional(),
        source_validity: z.enum(KNOWLEDGE_SOURCE_VALIDITIES).default("unknown"),
        source_observed_at: z.string().optional(),
        source_valid_from: z.string().optional(),
        source_valid_until: z.string().optional(),
        source_checked_at: z.string().optional(),
        scope: z.enum(KNOWLEDGE_SCOPES).default("workspace"),
        repository_id: z.string().trim().min(1).max(500).optional(),
        evidence_refs: z.array(EVIDENCE_REF).max(50).default([]),
        session_id: z.string().trim().min(1).max(200).optional(),
        incompatible: z
          .boolean()
          .default(false)
          .describe("Explicitly incompatible with this environment; blocks reuse"),
        files: FILES,
        source: SOURCE.source,
      }),
    },
    async (input) => {
      const {
        origin_id,
        operation_id,
        kind,
        title,
        summary,
        content,
        provenance,
        source_digest,
        source_ref,
        source_validity,
        source_observed_at,
        source_valid_from,
        source_valid_until,
        source_checked_at,
        scope,
        repository_id,
        evidence_refs,
        session_id,
        incompatible,
        files,
        source,
      } = input;
      try {
        const result = await withBackend(source, (backend) =>
          backend.remember({
            originId: origin_id,
            operationId: operation_id,
            kind: kind as KnowledgeKind,
            title,
            summary,
            content,
            provenance,
            sourceDigest: source_digest,
            sourceRef: source_ref,
            sourceValidity: source_validity,
            sourceObservedAt: source_observed_at,
            sourceValidFrom: source_valid_from,
            sourceValidUntil: source_valid_until,
            sourceCheckedAt: source_checked_at,
            scope,
            repositoryId: repository_id,
            evidenceRefs: evidence_refs,
            sessionId: session_id,
            incompatible,
            codeAnchors: files ? anchorFiles(files, process.cwd()) : undefined,
          }),
        );
        // A reused note may hold someone else's text, which was not shown.
        if (!result.reused) shown.set(result.id, result.revision);
        return {
          content: [
            {
              type: "text" as const,
              text: `Remembered ${sanitizeForLog(result.id, "memory_id")} (revision ${result.revision}, ${result.status}); reuse recommendation: ${result.reuseRecommendation}.`,
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        logger.error("remember_memory failed", { error: sanitizeForLog(error) });
        throw error;
      }
    },
  );

  server.registerTool(
    "search_memory",
    {
      description:
        "Search private team memory and the user's personal notes. Each result is labeled layer: team or personal. Returns ref + revision, kind, scope, an excerpt of the content, evidence level, freshness, and a reuse recommendation of supported, candidate, or blocked with a reason.",
      inputSchema: z.object({
        query: z.string().trim().min(1).max(500),
        limit: z.number().int().min(1).max(50).default(3),
        kind: z.enum(KNOWLEDGE_KINDS).optional(),
        scope: z.enum(KNOWLEDGE_SCOPES).optional(),
        repository_id: z.string().trim().min(1).max(500).optional(),
        include_stale: z
          .boolean()
          .default(false)
          .describe(
            "Include entries whose source is stale or expired, and rank by relevance alone. By default entries whose anchored files changed (codeChanged) rank lower.",
          ),
        source: SOURCE.source,
      }),
    },
    async ({ query, limit, kind, scope, repository_id, include_stale, source }) => {
      try {
        // The personal store is read-only here and absent until dreaming creates it.
        const personal = openExistingPersonalBackend(home());
        let results;
        try {
          results = await withBackend(source, (backend) =>
            searchLayers(
              backend,
              personal,
              {
                query,
                limit,
                kind: kind as KnowledgeKind,
                scope,
                repositoryId: repository_id,
                includeStale: include_stale,
              },
              personalRepo(),
            ),
          );
        } finally {
          personal?.close();
        }
        // A hit shows an excerpt, not the text: it never replaces what get_memory showed.
        for (const item of results)
          if (!shown.has(item.id)) shown.set(item.id, item.currentRevision);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(results, null, 2) }],
          structuredContent: { items: results },
        };
      } catch (error) {
        logger.error("search_memory failed", { error: sanitizeForLog(error) });
        throw error;
      }
    },
  );

  server.registerTool(
    "get_memory",
    {
      description:
        "Get one memory (team or personal, labeled by layer) with its current revision, evidence, and history. Accepts a memory ID or a pre-migration solution ID.",
      inputSchema: z.object({
        id: z.string().trim().min(1).max(200),
        include_history: z.boolean().default(true),
        source: SOURCE.source,
      }),
    },
    async ({ id, include_history, source }) => {
      try {
        const personal = openExistingPersonalBackend(home());
        let result;
        try {
          result = await withBackend(source, (backend) =>
            getFromLayers(backend, personal, id, include_history, personalRepo()),
          );
        } finally {
          personal?.close();
        }
        shown.set(id, result.item.currentRevision);
        shown.set(result.item.id, result.item.currentRevision);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
        };
      } catch (error) {
        logger.error("get_memory failed", { error: sanitizeForLog(error) });
        throw error;
      }
    },
  );

  server.registerTool(
    "revise_memory",
    {
      description:
        "Append a new revision to a memory, replacing its text for everyone. Read it with get_memory first: a revision based on text that someone else replaced since is refused, so read it again and merge. Revisions reset the item to provisional.",
      inputSchema: z.object({
        memory_id: z.string().trim().min(1).max(200),
        expected_revision: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Revision your edit is based on; defaults to the one you last read"),
        operation_id: z.string().trim().min(8).max(200).optional(),
        kind: z.enum(KNOWLEDGE_KINDS),
        title: z.string().trim().min(1).max(500),
        summary: z.string().trim().max(20_000).optional(),
        content: z.unknown(),
        provenance: z.record(z.string(), z.unknown()).default({}),
        source_digest: z.string().trim().min(1).max(512),
        source_ref: z.string().trim().max(2_000).optional(),
        source_validity: z.enum(KNOWLEDGE_SOURCE_VALIDITIES).default("unknown"),
        scope: z.enum(KNOWLEDGE_SCOPES).default("workspace"),
        repository_id: z.string().trim().min(1).max(500).optional(),
        evidence_refs: z.array(EVIDENCE_REF).max(50).default([]),
        session_id: z.string().trim().min(1).max(200).optional(),
        incompatible: z
          .boolean()
          .default(false)
          .describe("Explicitly incompatible with this environment; blocks reuse"),
        files: FILES,
        source: SOURCE.source,
      }),
    },
    async (input) => {
      const {
        memory_id,
        expected_revision,
        operation_id,
        kind,
        title,
        summary,
        content,
        provenance,
        source_digest,
        source_ref,
        source_validity,
        scope,
        repository_id,
        evidence_refs,
        session_id,
        incompatible,
        files,
        source,
      } = input;
      try {
        const result = await withBackend(source, (backend) =>
          backend.revise({
            id: memory_id,
            expectedRevision: expected_revision ?? shown.get(memory_id),
            operationId: operation_id,
            kind: kind as KnowledgeKind,
            title,
            summary,
            content,
            provenance,
            sourceDigest: source_digest,
            sourceRef: source_ref,
            sourceValidity: source_validity,
            scope,
            repositoryId: repository_id,
            evidenceRefs: evidence_refs,
            sessionId: session_id,
            incompatible,
            codeAnchors: files ? anchorFiles(files, process.cwd()) : undefined,
          }),
        );
        shown.set(memory_id, result.revision);
        shown.set(result.id, result.revision);
        return {
          content: [
            {
              type: "text" as const,
              text: `Memory ${sanitizeForLog(result.id, "memory_id")} revised to revision ${result.revision}; it remains provisional.`,
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        logger.error("revise_memory failed", { error: sanitizeForLog(error) });
        throw error;
      }
    },
  );

  server.registerTool(
    "record_memory_outcome",
    {
      description:
        "Record what happened when memory was applied: an applied-use outcome (decisive, partial, ineffective) or a real-environment conflict. Conflicts quarantine the memory immediately; repeated ineffective uses trigger revalidation.",
      inputSchema: z.object({
        memory_id: z.string().trim().min(1).max(200),
        episode_id: z.string().trim().min(1).max(200),
        outcome: z.enum(["decisive", "partial", "ineffective"]).optional(),
        conflict: z.boolean().default(false),
        conflict_reason: z.string().trim().max(20_000).optional(),
        conflict_evidence: z.unknown().optional(),
        applied_summary: z.string().trim().max(20_000).optional(),
        verification_evidence: z.unknown().optional(),
        verification_level: z.enum(["high", "medium"]).default("medium"),
        source: SOURCE.source,
      }),
    },
    async ({
      memory_id,
      episode_id,
      outcome,
      conflict,
      conflict_reason,
      conflict_evidence,
      applied_summary,
      verification_evidence,
      verification_level,
      source,
    }) => {
      try {
        if (conflict) {
          const result = await withBackend(source, (backend) =>
            backend.reportConflict({
              knowledgeId: memory_id,
              episodeId: episode_id,
              reason: conflict_reason ?? "Agent reported a conflict without a reason.",
              evidence: conflict_evidence ?? null,
              revision: shown.get(memory_id),
            }),
          );
          return {
            content: [
              {
                type: "text" as const,
                text: result.quarantined
                  ? `Memory ${sanitizeForLog(memory_id, "memory_id")} was quarantined after a conflict; it will not be reused.`
                  : `Conflict recorded against an older revision of memory ${sanitizeForLog(memory_id, "memory_id")}, which was revised since; read it again.`,
              },
            ],
            structuredContent: result,
          };
        }
        if (!outcome) {
          throw new Error("Provide outcome (decisive, partial, ineffective) or set conflict=true");
        }
        const result = await withBackend(source, (backend) =>
          backend.recordUse({
            knowledgeId: memory_id,
            episodeId: episode_id,
            outcome,
            appliedSummary: applied_summary ?? `Reported ${outcome} via record_memory_outcome.`,
            verificationEvidence: verification_evidence ?? null,
            verificationLevel: verification_level,
            revision: shown.get(memory_id),
          }),
        );
        return {
          content: [
            {
              type: "text" as const,
              text: `Recorded ${outcome} use of memory ${sanitizeForLog(memory_id, "memory_id")}; status ${result.status}, recommendation ${result.reuseRecommendation.decision}.`,
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        logger.error("record_memory_outcome failed", { error: sanitizeForLog(error) });
        throw error;
      }
    },
  );

  server.registerTool(
    "retract_memory",
    {
      description:
        'Retract or delete a memory you own. mode "retract" hides it from retrieval while keeping history; mode "delete" purges content, revisions, and queued payloads, keeping only a tombstone.',
      inputSchema: z.object({
        memory_id: z.string().trim().min(1).max(200),
        mode: z.enum(["retract", "delete"]).default("retract"),
        source: SOURCE.source,
      }),
    },
    async ({ memory_id, mode, source }) => {
      try {
        const result =
          mode === "delete"
            ? await withBackend(source, (backend) => backend.delete(memory_id))
            : await withBackend(source, (backend) => backend.retract(memory_id));
        return {
          content: [
            {
              type: "text" as const,
              text:
                mode === "delete"
                  ? `Memory ${sanitizeForLog(memory_id, "memory_id")} deleted; only a tombstone remains.`
                  : `Memory ${sanitizeForLog(memory_id, "memory_id")} retracted; hidden from retrieval, history kept.`,
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        logger.error("retract_memory failed", { error: sanitizeForLog(error) });
        throw error;
      }
    },
  );
}
