import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { violatesDenyList } from "../mcp/knowledge";
import { INDEX_MAX_BYTES, INDEX_MAX_LINES } from "./paths";
import { INDEX_TEXT_MAX_CHARS } from "./schema";

export type IndexLine = { text: string; noteId: string };

/**
 * Render the injected index: one `- <text> (mem:<id>)` line per entry, within
 * INDEX_MAX_LINES / INDEX_MAX_BYTES. Entries that trip the knowledge deny-list
 * are dropped; later duplicates of the same text are dropped. Pure.
 */
export function renderIndex(lines: IndexLine[]): { content: string; dropped: number } {
  const out: string[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  let dropped = 0;
  for (const line of lines) {
    const text = line.text.replace(/\s+/g, " ").trim().slice(0, INDEX_TEXT_MAX_CHARS);
    const rendered = `- ${text} (mem:${line.noteId})`;
    const size = Buffer.byteLength(rendered) + 1;
    if (
      !text ||
      seen.has(text) ||
      violatesDenyList(text) ||
      out.length >= INDEX_MAX_LINES ||
      bytes + size > INDEX_MAX_BYTES
    ) {
      dropped += 1;
      continue;
    }
    seen.add(text);
    out.push(rendered);
    bytes += size;
  }
  return { content: out.length > 0 ? `${out.join("\n")}\n` : "", dropped };
}

/** Replace the index file atomically so a reader never sees a half-written one. */
export function writeIndexFile(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, path);
}
