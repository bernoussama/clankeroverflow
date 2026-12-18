import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const condition = process.env.TEAM_PROOF_CONDITION ?? "no_memory";
const memoryEnabled = condition === "isolated_memory" || condition === "shared_memory";

const searchTool = /clankeroverflow_(?:search_solutions|search-solutions)$/i;
const captureTool =
  /clankeroverflow_(?:learn_solution|log_solution|publish_solution|record_solution_use|dismiss_solution|report_solution_conflict)$/i;
const debugTool =
  /^(?:read|grep|glob|list|ls|find|bash|shell|edit|write|patch|apply_patch|lsp)|(?:exec|terminal)$/i;
const captureCommand =
  /\bclanker(?:overflow)?\s+(?:learn|log|record-use|dismiss|report-conflict)\b/i;

function commandText(input) {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return "";
  const record = input;
  if (typeof record.command === "string") return record.command;
  return JSON.stringify(record);
}

/** True only for the first-class search tool. Bash `clanker search` is debug, as on OpenCode. */
export function isSearchCall(toolName) {
  return searchTool.test(String(toolName ?? ""));
}

export function isCaptureCall(toolName, input) {
  if (captureTool.test(String(toolName ?? ""))) return true;
  return String(toolName ?? "") === "bash" && captureCommand.test(commandText(input));
}

export function isDebugCall(toolName) {
  return debugTool.test(String(toolName ?? ""));
}

const failedStatuses = new Set([
  "error",
  "failed",
  "failure",
  "timeout",
  "timed_out",
  "timed-out",
  "cancelled",
  "canceled",
  "aborted",
]);

/** Pi may report a failed tool with isError, a status, or a timeout marker. */
export function isSuccessfulToolEnd(status) {
  if (status === undefined) return true;
  if (typeof status === "boolean") return !status;
  if (typeof status === "string") return !failedStatuses.has(status.toLowerCase());
  if (!status || typeof status !== "object") return true;
  const record = status;
  if (record.isError === true || record.timedOut === true || record.timeout === true) return false;
  if (typeof record.status === "string" && failedStatuses.has(record.status.toLowerCase())) {
    return false;
  }
  return record.error === undefined || record.error === null;
}

/**
 * Gate debugging on one completed memory search and block direct memory writes.
 * Unlock only after search_solutions execution ends, matching the OpenCode after-hook.
 */
export function createTeamProofGate() {
  const episodeId = process.env.TEAM_PROOF_EPISODE_ID ?? "unknown-episode";
  const stateRoot = process.env.TEAM_PROOF_WORKER_STATE ?? "/tmp/worker-state";
  const searchMarker = join(stateRoot, "searches", `${episodeId}.json`);
  let searched = false;

  return {
    memoryEnabled,
    get searched() {
      return searched;
    },
    beforeToolCall(toolName, input) {
      if (!memoryEnabled) return;
      if (isSearchCall(toolName)) return;
      if (isCaptureCall(toolName, input)) {
        return {
          block: true,
          reason:
            "Memory adapter blocks solution capture until the external verifier passes. Use team_proof_memory_candidate instead.",
        };
      }
      if (!searched && isDebugCall(toolName)) {
        return {
          block: true,
          reason:
            "Memory adapter requires clankeroverflow_search_solutions before inspection, shell commands, or edits.",
        };
      }
    },
    async afterToolEnd(toolName, status) {
      if (!memoryEnabled || !isSearchCall(toolName)) return;
      if (!isSuccessfulToolEnd(status)) return;
      searched = true;
      await mkdir(join(stateRoot, "searches"), { recursive: true });
      await writeFile(searchMarker, `${JSON.stringify({ schemaVersion: 1, episodeId })}\n`, {
        mode: 0o600,
      });
    },
  };
}
