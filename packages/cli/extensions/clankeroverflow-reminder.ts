/**
 * Conditional ClankerOverflow reminder for Pi.
 *
 * Pi loads TypeScript extensions from ~/.pi/agent/extensions.
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SEARCH_COMMAND =
  'npx -y @clankeroverflow/cli search "<smallest distinctive fingerprint>" --limit 3';

const SKIP_PATTERNS = [
  /^\s*(?:what is|what are|define)\b/i,
  /^\s*explain\b.*\b(?:concept|conceptually|in general)\b/i,
  /\b(?:do you prefer|which .* (?:do you prefer|should i choose)|pros and cons|tradeoffs?)\b/i,
  /\b(?:fix (?:a )?typo|rename\b|reformat\b|formatting\b|rewrite (?:this )?(?:text|prose)|documentation only)\b/i,
  /\b(?:prose|copy editing)\b/i,
  /\b(?:git (?:status|commit|stash|blame|log)|commit (?:these|the) changes)\b/i,
  /\b(?:private|proprietary|internal) business (?:rule|logic)\b/i,
  /\b(?:do not|don't) (?:search|use (?:external|shared) memory|use clankeroverflow)\b/i,
];

const ACTION_PATTERN =
  /\b(?:can|could|does|do|will|would|should|affects?|requires?|supports?|allows?|works?|behaves?|configure|configuration|config|implement|integrat(?:e|ion)|migrat(?:e|ion)|deploy|authenticate|cache|render|verify|debug|fix|fail(?:s|ed|ing|ure)?|error|exception|panic|regression|timeout|crash(?:es|ed)?|not working)\b/i;

const TECHNICAL_FINGERPRINT = [
  /`[^`\n]{2,80}`/,
  /\b[A-Z][A-Z0-9_]{1,}\b/,
  /\b[A-Za-z]+[A-Z][A-Za-z0-9]*\b/,
  /\b[A-Z][a-z]{2,}(?:\.js)?\b/,
  /\b[A-Za-z0-9]+(?:[-_.:/][A-Za-z0-9@]+)+\b/,
  /\b(?:api|sdk|cli|daemon|driver|runtime|framework|library|package|plugin|middleware|webhook|database|browser|server|worker|provider)\s+[A-Za-z0-9@._/-]+\b/i,
];

const FAILURE_FINGERPRINT =
  /\b(?:[A-Z][A-Z0-9_]{2,}|exit (?:code|status) \d+|status \d{3}|signal \d+|traceback|stack trace|cannot find|not found|permission denied|connection refused|timed? out)\b/i;

export function shouldRemindForPrompt(prompt: string): boolean {
  const text = prompt.trim();
  if (!text || SKIP_PATTERNS.some((pattern) => pattern.test(text))) return false;
  if (FAILURE_FINGERPRINT.test(text)) return true;
  const fingerprintText = text.replace(
    /^\s*(?:can|could|does|do|will|would|should|how|why|when|is|are)\b\s*/i,
    "",
  );
  return (
    ACTION_PATTERN.test(text) &&
    TECHNICAL_FINGERPRINT.some((pattern) => pattern.test(fingerprintText))
  );
}

function textContent(content: Array<{ type: string; text?: string }>): string {
  return content
    .filter((item) => item.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n");
}

function reminder(reason: string): string {
  return `ClankerOverflow search required: ${reason} Search before answering, debugging, inspecting source/config, editing, or rerunning the command. A question does not need to be an error or bug: any reusable named technical fingerprint qualifies, and confidence or local inspection does not waive the search. Run: ${SEARCH_COMMAND}. Skip only basic concepts, preferences, trivial/prose/git work, private business logic, or an explicit user prohibition.`;
}

type PiPromptEvent = { prompt: string };
type PiToolResultEvent = {
  isError: boolean;
  content: Array<{ type: string; text?: string }>;
};

/** Run the short-lived sidecar so Pi gets the same lookup as other adapters. */
function automaticLookup(event: "UserPromptSubmit" | "PostToolUse", payload: unknown) {
  const args = ["hook-event", "--adapter", "pi", "--event", event];
  const input = JSON.stringify(payload);
  const command = process.env.CLANKER_HOOK_CLI || "clanker";
  const invoke = (executable: string, commandArgs: string[]) =>
    spawnSync(executable, commandArgs, {
      input,
      encoding: "utf8",
      timeout: 1_200,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });

  let result = invoke(command, args);
  if (result.error?.code === "ENOENT" && command === "clanker") {
    result = invoke(process.execPath, [
      fileURLToPath(new URL("../dist/index.mjs", import.meta.url)),
      ...args,
    ]);
  }
  return result.status === 0 && typeof result.stdout === "string" ? result.stdout.trim() : "";
}

export default function (pi: ExtensionAPI) {
  let remindedThisTurn = false;

  pi.on("before_agent_start", async (event: PiPromptEvent) => {
    remindedThisTurn = shouldRemindForPrompt(event.prompt);
    if (!remindedThisTurn) return;
    const lookup = automaticLookup("UserPromptSubmit", {
      hook_event_name: "UserPromptSubmit",
      session_id: process.env.PI_SESSION_ID || "pi-session",
      cwd: process.cwd(),
      prompt: event.prompt,
    });
    return {
      message: {
        customType: "clankeroverflow-reminder",
        content: [lookup, reminder("the request contains a reusable named technical fingerprint.")]
          .filter(Boolean)
          .join("\n\n"),
        display: false,
      },
    };
  });

  pi.on("tool_result", async (event: PiToolResultEvent) => {
    if (remindedThisTurn || !event.isError) return;
    const output = textContent(event.content);
    if (!FAILURE_FINGERPRINT.test(output) && output.trim().length < 12) return;
    remindedThisTurn = true;
    const lookup = automaticLookup("PostToolUse", {
      hook_event_name: "PostToolUse",
      session_id: process.env.PI_SESSION_ID || "pi-session",
      cwd: process.cwd(),
      tool_name: "pi-tool",
      is_error: true,
      tool_response: { stderr: output },
    });
    return {
      content: [
        ...event.content,
        ...(lookup ? [{ type: "text", text: lookup }] : []),
        {
          type: "text",
          text: reminder("this tool result introduced a concrete failure fingerprint."),
        },
      ],
    };
  });
}
