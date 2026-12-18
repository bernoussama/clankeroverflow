import { z } from "zod";

/** Files one memory can be anchored to; more than this is not a focused fix. */
export const MAX_CODE_ANCHORS = 20;

/**
 * A file a memory depends on, in a form any machine with the same repository
 * can check: `repo` is the repository identity (normalized origin remote, or
 * `local:<hash>` for a repo without one), `path` is relative to the repo
 * root, `sha256` is the file content at save time. Never an absolute path.
 * Stored and synced with the note; staleness is computed by whoever has the
 * code checked out.
 */
export const codeAnchorSchema = z.object({
  repo: z.string().trim().min(1).max(300),
  path: z
    .string()
    .min(1)
    .max(1_000)
    .refine((p) => !p.startsWith("/") && !/^[A-Za-z]:/.test(p) && !p.split(/[\\/]/).includes(".."), {
      message: "must be a repository-relative path",
    }),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export type CodeAnchor = z.infer<typeof codeAnchorSchema>;

export const codeAnchorsSchema = z.array(codeAnchorSchema).max(MAX_CODE_ANCHORS);

/** Parse stored or received anchors; anything malformed means no anchors. */
export function parseCodeAnchors(raw: unknown): CodeAnchor[] {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  const parsed = codeAnchorsSchema.safeParse(value);
  return parsed.success ? parsed.data : [];
}
