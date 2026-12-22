import { z } from "zod";

/** Files one memory can be anchored to; more than this is not a focused fix. */
export const MAX_CODE_ANCHORS = 20;

/**
 * A file a memory depends on, in a form any machine with the same repository
 * can check: `repo` is the repository identity (normalized remote URL, or
 * `local:<hash>` for a repo without one), `path` is relative to the repo
 * root, `sha256` is the file content at save time, `blob` is its git blob id
 * (same for every line-ending setting, and findable after a rename). Never an
 * absolute path.
 * Stored and synced with the note; staleness is computed by whoever has the
 * code checked out.
 */
/** `host[:port]/owner/repo...` (no scheme, credentials or spaces) or `local:<16 hex>`. */
const REPO_IDENTITY = /^(?:local:[0-9a-f]{16}|[a-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~+-]+)+)$/;
/** Slash-separated relative segments: no leading slash, drive, backslash, control chars or `..`. */
const isRepoRelativePath = (p: string) =>
  !p.startsWith("/") &&
  !/^[A-Za-z]:/.test(p) &&
  !/[\\\u0000-\u001f\u007f]/.test(p) &&
  p.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");

export const codeAnchorSchema = z.object({
  repo: z.string().max(300).regex(REPO_IDENTITY, { message: "must be a repository identity" }),
  path: z.string().min(1).max(1_000).refine(isRepoRelativePath, {
    message: "must be a repository-relative path",
  }),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  blob: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional(),
});

export type CodeAnchor = z.infer<typeof codeAnchorSchema>;

export const codeAnchorsSchema = z.array(codeAnchorSchema).max(MAX_CODE_ANCHORS);

/** Parse stored or received anchors; malformed entries are dropped. */
export function parseCodeAnchors(raw: unknown): CodeAnchor[] {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  // Per anchor, so one malformed entry (e.g. an old format) drops only itself.
  return value
    .map((entry) => codeAnchorSchema.safeParse(entry))
    .flatMap((parsed) => (parsed.success ? [parsed.data] : []))
    .slice(0, MAX_CODE_ANCHORS);
}
