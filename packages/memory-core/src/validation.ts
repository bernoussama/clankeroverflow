import { z } from "zod";

import { BODY_MAX_BYTES, byteLength } from "./evidence";
import { MEMORY_KINDS, STORAGE_STATUSES } from "./kinds";

/**
 * Candidate validation shared by capture tools, the CLI backend, and the
 * hosted router (plan §3.9): every candidate must pass scope, envelope, and
 * identifier checks before it is stored or queued.
 */

export const MAX_TITLE = 500;
export const MAX_SUMMARY = 20_000;

export function contentFitsEnvelope(value: unknown): boolean {
  try {
    const serialized = JSON.stringify(value ?? null);
    return typeof serialized === "string" && byteLength(serialized) <= BODY_MAX_BYTES * 12.5; // 100 KiB stored envelope
  } catch {
    return false;
  }
}

export const scopeSchema = z.enum(["workspace", "repository"]);

export const evidenceRefSchema = z.string().trim().min(8).max(200);

export const rememberCandidateSchema = z
  .object({
    originId: z.string().trim().min(1).max(200).optional(),
    operationId: z.string().trim().min(8).max(200).optional(),
    kind: z.enum(MEMORY_KINDS),
    title: z.string().trim().min(1).max(MAX_TITLE),
    summary: z.string().trim().max(MAX_SUMMARY).optional(),
    content: z.unknown().refine(contentFitsEnvelope, { message: "content is too large" }),
    scope: scopeSchema.default("workspace"),
    repositoryId: z.string().trim().min(1).max(500).optional(),
    evidenceRefs: z.array(evidenceRefSchema).max(50).default([]),
  })
  .superRefine((input, ctx) => {
    if (input.scope === "repository" && !input.repositoryId) {
      ctx.addIssue({
        code: "custom",
        path: ["repositoryId"],
        message: "repository scope requires repositoryId",
      });
    }
  });

export const statusListSchema = z.array(z.enum(STORAGE_STATUSES)).max(STORAGE_STATUSES.length);

export type RememberCandidate = z.infer<typeof rememberCandidateSchema>;

/** Duplication key: origin IDs make capture idempotent within a workspace. */
export function originKeyFor(input: {
  workspaceId: string;
  originId?: string | null;
  repositoryId?: string | null;
}): string {
  return [input.workspaceId, input.repositoryId ?? "-", input.originId ?? ""].join("|");
}
