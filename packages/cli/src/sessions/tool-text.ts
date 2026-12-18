import { redactSecrets } from "@clankeroverflow/memory-core";

const MAX_TOOL_TEXT = 2048;

// Bulk-body fields (file contents, edit hunks). Dropped at any depth; paths and commands stay.
const BULK_KEYS = new Set([
  "content",
  "contents",
  "file_text",
  "old_string",
  "new_string",
  "old_str",
  "new_str",
  "new_source",
  "patch",
  "diff",
]);

/** Redact every string leaf and drop bulk-body fields, so escaping never splits a secret. */
function scrub(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !BULK_KEYS.has(key))
        .map(([key, v]) => [key, scrub(v)]),
    );
  }
  return value;
}

/** Cut to `MAX_TOOL_TEXT` UTF-16 units without splitting a surrogate pair; append `…` when cut. */
export function capToolText(text: string) {
  if (text.length <= MAX_TOOL_TEXT) return text;
  let end = MAX_TOOL_TEXT;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

/** Stored text for a tool call whose input is an object: scrubbed, serialized, capped. */
export function toolInputText(input: unknown) {
  // The final pass catches `"password":"x"` shapes that only exist once serialized.
  return capToolText(redactSecrets(JSON.stringify(scrub(input ?? {}))));
}

/** Codex apply_patch input reduced to its file header lines; the patch body is dropped. */
export function patchHeaderText(patch: string) {
  const headers = patch
    .split("\n")
    .filter((line) => /^\*\*\* (?:Update File|Add File|Delete File|Move to): /.test(line));
  return capToolText(redactSecrets(headers.join("\n")));
}

/** Codex function_call arguments: parse the JSON string when possible, else redact raw. */
export function rawArgumentsText(raw: string) {
  try {
    return toolInputText(JSON.parse(raw));
  } catch {
    return capToolText(redactSecrets(raw));
  }
}
