import { Type } from "typebox";

import { createTeamProofGate } from "./team-proof-gate.mjs";
import { SEARCH_TOOL_NAME, runClankerSearch } from "./team_proof_search.mjs";
import { stageMemoryCandidate } from "./team_proof_memory_candidate.mjs";

const condition = process.env.TEAM_PROOF_CONDITION ?? "no_memory";
const memoryEnabled = condition === "isolated_memory" || condition === "shared_memory";

export default function (pi: {
  on: (event: string, handler: (...args: never[]) => unknown) => void;
  registerTool: (tool: Record<string, unknown>) => void;
}) {
  if (!memoryEnabled) return;

  const gate = createTeamProofGate();

  pi.on("tool_call", async (event: { toolName: string; input: unknown }) => {
    return gate.beforeToolCall(event.toolName, event.input);
  });

  pi.on(
    "tool_execution_end",
    async (event: {
      toolName: string;
      isError?: boolean;
      status?: unknown;
      timedOut?: boolean;
      timeout?: boolean;
      error?: unknown;
    }) => {
      await gate.afterToolEnd(event.toolName, {
        isError: event.isError,
        status: event.status,
        timedOut: event.timedOut,
        timeout: event.timeout,
        error: event.error,
      });
    },
  );

  pi.registerTool({
    name: SEARCH_TOOL_NAME,
    label: "Search solutions",
    description:
      "Search ClankerOverflow before fresh debugging whenever an error, stack trace, failing command, failing test, CI/build failure, regression, dependency issue, runtime failure, unfamiliar tool behavior, or reusable implementation problem appears. Default auto mode tries exact keyword search, then tiered keyword retrieval after a miss. Use the smallest distinctive literal fingerprint.",
    promptSnippet: "Search ClankerOverflow before inspecting files or running shell commands",
    promptGuidelines: [
      "Use clankeroverflow_search_solutions before inspection, shell commands, or edits.",
      "Do not use bash clanker search; call clankeroverflow_search_solutions instead.",
    ],
    parameters: Type.Object({
      query: Type.String({
        description:
          "Smallest distinctive keyword fingerprint, such as an error code, command, package, or short sanitized error phrase.",
      }),
      limit: Type.Optional(
        Type.Number({ description: "Number of results to return (1-20, default: 1)" }),
      ),
      mode: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("keyword")])),
      source: Type.Optional(
        Type.Union([Type.Literal("configured"), Type.Literal("local"), Type.Literal("remote")]),
      ),
    }),
    async execute(
      _toolCallId: string,
      params: { query: string; limit?: number; mode?: string; source?: string },
      signal?: AbortSignal,
    ) {
      const text = await runClankerSearch(params, signal);
      return { content: [{ type: "text", text }] };
    },
  });

  pi.registerTool({
    name: "team_proof_memory_candidate",
    label: "Memory candidate",
    description:
      "Propose one sanitized post-verification memory action. This does not save anything. Use learn for a new reusable fix, reuse when a searched solution was decisive, or dismiss when the result is unsafe, inapplicable, or not worth saving.",
    promptSnippet: "Stage one post-verifier memory action. This does not persist.",
    promptGuidelines: [
      "Use team_proof_memory_candidate after local verification. Do not call learn_solution or clanker learn.",
    ],
    parameters: Type.Object({
      decision: Type.Union([Type.Literal("learn"), Type.Literal("reuse"), Type.Literal("dismiss")]),
      problem: Type.Optional(Type.String()),
      root_cause: Type.Optional(Type.String()),
      solution: Type.Optional(Type.String()),
      verification: Type.Optional(Type.String()),
      tags: Type.Optional(Type.String()),
      fingerprints: Type.Optional(Type.String()),
      solution_id: Type.Optional(Type.String()),
      applied_summary: Type.Optional(Type.String()),
      reason: Type.Optional(Type.String()),
    }),
    async execute(_toolCallId: string, params: Record<string, string | undefined>) {
      const text = await stageMemoryCandidate(params);
      return { content: [{ type: "text", text }] };
    },
  });
}
