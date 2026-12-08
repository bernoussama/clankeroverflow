import type { OpenCodeRunMetadata } from "./record-opencode-team-proof";
import { normalizePiEvents, parsePiNdjson, type PiJsonEvent } from "./pi-team-proof";
import type { TeamRunRecord } from "./opencode-team-proof";

export const PI_MODEL = "deepseek/deepseek-v4-flash-0731";
export const PI_XHIGH_MODEL = "openai/gpt-5.6-luna";

export function piThinkingLevelForModel(model = PI_MODEL) {
  return model.replace(/^openrouter\//, "") === PI_XHIGH_MODEL ? "xhigh" : "max";
}

export function piArgs(
  prompt: string,
  model = PI_MODEL,
  thinking = piThinkingLevelForModel(model),
) {
  return [
    "--mode",
    "json",
    "--no-session",
    "--exclude-tools",
    "ask_question",
    "--thinking",
    thinking,
    "--provider",
    "openrouter",
    "--model",
    model.replace(/^openrouter\//, ""),
    ...(prompt ? [prompt] : []),
  ];
}

/** Convert a frozen Pi JSON stream into the normalized run contract used by grading. */
export function recordPiEvents(
  source: string | PiJsonEvent[],
  metadata: OpenCodeRunMetadata,
  elapsedMs = 0,
): TeamRunRecord {
  const events = typeof source === "string" ? parsePiNdjson(source) : source;
  const trace = normalizePiEvents(events);
  return {
    benchmarkId: metadata.benchmarkId ?? "opencode-team-proof",
    repetition: metadata.repetition ?? 1,
    condition: metadata.condition,
    scenarioId: metadata.scenarioId,
    familyId: metadata.familyId ?? metadata.scenarioId,
    episode: metadata.episode,
    workerId: metadata.workerId ?? "worker-1",
    installationId: metadata.installationId ?? null,
    sessionId: trace.sessionId,
    attempt: metadata.attempt ?? 1,
    status: trace.completed
      ? "completed"
      : trace.errors.length > 0
        ? "model_error"
        : "runner_error",
    usage: { ...trace.usage, elapsedMs },
    toolCalls: trace.toolCalls,
    text: trace.text,
    finalAnswer: trace.finalAnswer,
    errors: trace.errors,
    verifier: metadata.verifier ?? { passed: false, evidence: "not run" },
    changedFiles: metadata.changedFiles ?? [],
    solutionDelta: metadata.solutionDelta ?? [],
    evidenceDelta: metadata.evidenceDelta ?? [],
    captureEligible: metadata.captureEligible,
    searchRequired: metadata.searchRequired,
    secretCanaries: metadata.secretCanaries,
    upstreamSeedFailed: metadata.upstreamSeedFailed,
  };
}
