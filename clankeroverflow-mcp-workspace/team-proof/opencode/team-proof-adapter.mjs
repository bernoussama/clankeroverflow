import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const condition = process.env.TEAM_PROOF_CONDITION ?? "no_memory";
const episodeId = process.env.TEAM_PROOF_EPISODE_ID ?? "unknown-episode";
const stateRoot = process.env.TEAM_PROOF_WORKER_STATE ?? "/tmp/worker-state";
const memoryEnabled = condition === "isolated_memory" || condition === "shared_memory";
const searchMarker = join(stateRoot, "searches", `${episodeId}.json`);

const searchTool = /clankeroverflow_(?:search_solutions|search-solutions)$/i;
const captureTool =
  /clankeroverflow_(?:learn_solution|log_solution|publish_solution|record_solution_use|dismiss_solution|report_solution_conflict)$/i;
const debugTool =
  /^(?:read|grep|glob|list|bash|shell|edit|write|patch|apply_patch|lsp)|(?:exec|terminal)$/i;
const captureCommand =
  /\bclanker(?:overflow)?\s+(?:learn|log|record-use|dismiss|report-conflict)\b/i;
/**
 * Gate debugging on one memory search and block direct memory writes. The
 * separate custom tool stages a proposal after it observes the search marker.
 */
export const TeamProofMemoryAdapter = async () => {
  if (!memoryEnabled) return {};
  let searched = false;

  return {
    "tool.execute.before": async (input, output) => {
      const name = String(input.tool ?? "");
      if (searchTool.test(name)) return;
      if (captureTool.test(name)) {
        throw new Error(
          "Memory adapter blocks solution capture until the external verifier passes. Use team_proof_memory_candidate instead.",
        );
      }
      if (name === "bash" && captureCommand.test(String(output.args?.command ?? ""))) {
        throw new Error(
          "Memory adapter blocks clanker learn/log until the external verifier passes.",
        );
      }
      if (!searched && debugTool.test(name)) {
        throw new Error(
          "Memory adapter requires clankeroverflow_search_solutions before inspection, shell commands, or edits.",
        );
      }
    },

    "tool.execute.after": async (input) => {
      const name = String(input.tool ?? "");
      if (!searchTool.test(name)) return;
      searched = true;
      await mkdir(join(stateRoot, "searches"), { recursive: true });
      await writeFile(searchMarker, `${JSON.stringify({ schemaVersion: 1, episodeId })}\n`, {
        mode: 0o600,
      });
    },
  };
};
