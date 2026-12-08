#!/usr/bin/env node
/**
 * Compatibility launcher for harnesses that still execute the packaged hook
 * scripts. The stateful work lives in `clanker hook-event`; this file only
 * forwards one stdin payload and never keeps a daemon or writes JSON state.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function parsePayload(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function inferEvent(payload, fallback) {
  const value =
    payload.hook_event_name ||
    payload.hookEventName ||
    payload.event ||
    payload.type ||
    process.env.CLANKER_HOOK_EVENT ||
    "";
  const events = {
    UserPromptSubmit: "UserPromptSubmit",
    userPromptSubmit: "UserPromptSubmit",
    beforeSubmitPrompt: "UserPromptSubmit",
    PreToolUse: "PreToolUse",
    preToolUse: "PreToolUse",
    PostToolUse: "PostToolUse",
    postToolUse: "PostToolUse",
    Stop: "Stop",
    stop: "Stop",
    SessionStart: "SessionStart",
    sessionStart: "SessionStart",
    SessionEnd: "SessionEnd",
    sessionEnd: "SessionEnd",
  };
  if (events[value]) return events[value];
  if (payload.stop_hook_active || payload.stopHookActive) return "Stop";
  if (payload.prompt || payload.user_prompt || payload.userPrompt) return "UserPromptSubmit";
  return fallback;
}

function inferAdapter(payload) {
  if (process.env.CLANKER_HOOK_ADAPTER) return process.env.CLANKER_HOOK_ADAPTER;
  if (payload.toolName || payload.toolInput || payload.toolOutput) return "cursor";
  return "claude";
}

function invoke(command, args, raw) {
  return spawnSync(command, args, {
    input: raw,
    encoding: "utf8",
    timeout: 1_200,
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
}

export function runHookSidecar({ raw, defaultEvent = "PostToolUse", defaultAdapter } = {}) {
  const source = typeof raw === "string" ? raw : "";
  const payload = parsePayload(source);
  const adapter = defaultAdapter || inferAdapter(payload);
  const event = inferEvent(payload, defaultEvent);
  const args = ["hook-event", "--adapter", adapter, "--event", event];
  const command = process.env.CLANKER_HOOK_CLI || "clanker";
  let result = invoke(command, args, source);
  // A source checkout may not have its bin on PATH. Use the package build as a
  // local fallback, but only when the executable itself is missing.
  if (result.error?.code === "ENOENT" && command === "clanker") {
    const cliPath = fileURLToPath(new URL("../dist/index.mjs", import.meta.url));
    result = invoke(process.execPath, [cliPath, ...args], source);
  }
  if (result.status === 0 && typeof result.stdout === "string" && result.stdout) {
    process.stdout.write(result.stdout);
  }
}

export function runHookSidecarFromStdin(options = {}) {
  let raw = options.raw;
  if (raw === undefined) {
    try {
      raw = readFileSync(0, "utf8");
    } catch {
      raw = "";
    }
  }
  runHookSidecar({ ...options, raw });
}
