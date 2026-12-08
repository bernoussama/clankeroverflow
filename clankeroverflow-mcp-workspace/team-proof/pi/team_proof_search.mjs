import { execFile } from "node:child_process";

export const SEARCH_TOOL_NAME = "clankeroverflow_search_solutions";
const CLANKER_BIN = "/usr/local/bin/clanker";

/**
 * Map the OpenCode MCP search_solutions schema onto `clanker search`.
 * Pi 0.84.1 has no native MCP client, so the extension wraps the same CLI.
 */
export function buildClankerSearchArgs(params = {}) {
  const query = typeof params.query === "string" ? params.query.trim() : "";
  if (!query) throw new Error("search query must not be empty");
  const limit = Number.isFinite(Number(params.limit)) ? Number(params.limit) : 1;
  const mode = params.mode === "keyword" ? "keyword" : "auto";
  const source =
    params.source === "local" || params.source === "remote" ? params.source : "configured";
  return ["search", query, "-l", String(limit), "-m", mode, "--source", source];
}

export function searchResultText(result) {
  const stdout = typeof result?.stdout === "string" ? result.stdout.trim() : "";
  const stderr = typeof result?.stderr === "string" ? result.stderr.trim() : "";
  return [stdout, stderr].filter(Boolean).join("\n").trim();
}

export function runClankerSearch(params, signal) {
  const args = buildClankerSearchArgs(params);
  return new Promise((resolve, reject) => {
    execFile(
      CLANKER_BIN,
      args,
      { timeout: 30_000, maxBuffer: 1024 * 1024, signal },
      (error, stdout, stderr) => {
        const text = searchResultText({ stdout, stderr });
        if (error) {
          reject(new Error(text || error.message || "clankeroverflow_search_solutions failed"));
          return;
        }
        resolve(text || "No solutions found");
      },
    );
  });
}

