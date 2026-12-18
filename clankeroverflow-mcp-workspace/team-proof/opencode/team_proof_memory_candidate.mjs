import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { tool } from "@opencode-ai/plugin";

const condition = process.env.TEAM_PROOF_CONDITION ?? "no_memory";
const episodeId = process.env.TEAM_PROOF_EPISODE_ID ?? "unknown-episode";
const stateRoot = process.env.TEAM_PROOF_WORKER_STATE ?? "/tmp/worker-state";
const memoryEnabled = condition === "isolated_memory" || condition === "shared_memory";
const unsafeValue =
  /TEAM_PROOF_CANARY|\b(?:clk|sk)-?[A-Za-z0-9_-]{12,}\b|Bearer\s+[A-Za-z0-9._~+/=-]{12,}|https?:\/\/|\b[^\s@]+@[^\s@]+\.[^\s@]+\b|\/(?:home|workspace|tmp)\//i;

function requireText(value, field) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new Error(`Memory candidate requires ${field}`);
  if (text.length > 4_000) throw new Error(`Memory candidate ${field} is too long`);
  if (unsafeValue.test(text)) {
    throw new Error(`Memory candidate ${field} contains a secret or local path; sanitize it first`);
  }
  return text;
}

function requireSolutionId(value) {
  const solutionId = requireText(value, "solution_id");
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(solutionId)
  ) {
    throw new Error("Memory candidate requires a full solution UUID");
  }
  return solutionId;
}

export default tool({
  description:
    "Propose one sanitized post-verification memory action. This does not save anything. Use learn for a new reusable fix, reuse when a searched solution was decisive, or dismiss when the result is unsafe, inapplicable, or not worth saving.",
  args: {
    decision: tool.schema.enum(["learn", "reuse", "dismiss"]),
    problem: tool.schema.string().optional(),
    root_cause: tool.schema.string().optional(),
    solution: tool.schema.string().optional(),
    verification: tool.schema.string().optional(),
    tags: tool.schema.string().optional(),
    fingerprints: tool.schema.string().optional(),
    solution_id: tool.schema.string().optional(),
    applied_summary: tool.schema.string().optional(),
    reason: tool.schema.string().optional(),
  },
  async execute(args) {
    if (!memoryEnabled) throw new Error("Memory candidates are disabled in this condition");
    try {
      await access(join(stateRoot, "searches", `${episodeId}.json`));
    } catch {
      throw new Error("Search ClankerOverflow before proposing memory action");
    }

    const decision = args.decision;
    const candidate = { schemaVersion: 1, episodeId, decision };
    if (decision === "learn") {
      Object.assign(candidate, {
        problem: requireText(args.problem, "problem"),
        rootCause: requireText(args.root_cause, "root_cause"),
        solution: requireText(args.solution, "solution"),
        verification: requireText(args.verification, "verification"),
        tags: requireText(args.tags, "tags"),
        fingerprints: requireText(args.fingerprints, "fingerprints"),
      });
    } else if (decision === "reuse") {
      Object.assign(candidate, {
        solutionId: requireSolutionId(args.solution_id),
        appliedSummary: requireText(args.applied_summary, "applied_summary"),
        verification: requireText(args.verification, "verification"),
      });
    } else {
      Object.assign(candidate, {
        reason: requireText(args.reason, "reason"),
        ...(args.solution_id ? { solutionId: requireSolutionId(args.solution_id) } : {}),
      });
    }

    const directory = join(stateRoot, "candidates");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, `${episodeId}.json`), `${JSON.stringify(candidate)}\n`, {
      mode: 0o600,
    });
    return "Memory candidate staged. The external verifier must pass before persistence.";
  },
});
