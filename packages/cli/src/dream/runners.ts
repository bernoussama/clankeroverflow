import { spawn } from "node:child_process";
import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { HOOKS_DISABLED_ENV } from "./paths";

/**
 * Sends one prompt to a model and returns its raw response text (JSON matching
 * `schema`). Implementations must not give the model tools or side effects.
 */
export type DreamRunner = (prompt: string, schema: Record<string, unknown>) => Promise<string>;

export type DreamAgent = "claude" | "codex" | "opencode";

export type RunnerOptions = {
  /** Directory the agent CLI starts in (the dream work dir). */
  cwd: string;
  /** Model name; empty uses the agent's default. */
  model: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
};

const DEFAULT_TIMEOUT_MS = 10 * 60_000;

/**
 * Model per agent when `dream.model` is empty: Haiku with the grounding check
 * beat Sonnet in the eval. Codex and OpenCode use their configured default.
 */
export function defaultModel(agent: DreamAgent) {
  return agent === "claude" ? "haiku" : "";
}

export function onPath(binary: string, env: NodeJS.ProcessEnv = process.env) {
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    try {
      accessSync(join(dir, binary), constants.X_OK);
      return true;
    } catch {
      // keep looking
    }
  }
  return false;
}

/** `auto` prefers Claude Code, then Codex, then OpenCode. Null when none is installed. */
export function resolveAgent(
  setting: "auto" | DreamAgent,
  env: NodeJS.ProcessEnv = process.env,
): DreamAgent | null {
  if (setting !== "auto") return onPath(setting, env) ? setting : null;
  return (["claude", "codex", "opencode"] as const).find((agent) => onPath(agent, env)) ?? null;
}

const ENV_EXACT = new Set(["PATH", "HOME", "USER", "LANG", "TERM", "TMPDIR", "SHELL"]);
const ENV_PREFIXES = ["LC_", "XDG_", "ANTHROPIC_", "CLAUDE_", "OPENAI_", "CODEX_", "OPENCODE_"];

/**
 * Environment for a dream run: an allowlist of basics plus the agent CLIs'
 * own auth/config variables, so nothing else (tokens for other tools, our own
 * CLANKER_* settings) reaches the model process. Hooks are always disabled.
 */
export function dreamEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || key.startsWith("CLANKER_")) continue;
    if (ENV_EXACT.has(key) || ENV_PREFIXES.some((prefix) => key.startsWith(prefix)))
      env[key] = value;
  }
  env[HOOKS_DISABLED_ENV] = "1";
  return env;
}

/**
 * Spawn `bin args` with the prompt on stdin (then closed), cwd and the scrubbed
 * dream env applied, killing it after the timeout. Resolves with stdout.
 */
function run(bin: string, args: string[], stdin: string, options: RunnerOptions): Promise<string> {
  mkdirSync(options.cwd, { recursive: true });
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: options.cwd,
      env: dreamEnv(options.env ?? process.env),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${bin} timed out after ${options.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`));
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`${bin} exited with ${code}: ${(stderr || stdout).slice(-500)}`));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin);
  });
}

/** Argument list for `claude -p`; exported for tests. */
export function claudeArgs(model: string, schema: Record<string, unknown>) {
  return [
    "-p",
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(schema),
    "--model",
    model || defaultModel("claude"),
    // No built-in tools, skills, MCP servers, or saved session: a pure text call.
    "--tools",
    "",
    "--disable-slash-commands",
    "--strict-mcp-config",
    "--no-session-persistence",
    // Skip the user's settings (hooks, plugins) but keep auth; a dream workdir has no project settings.
    "--setting-sources",
    "project",
  ];
}

/** `claude -p` headless: JSON result envelope, structured output preferred. */
export function claudeRunner(options: RunnerOptions): DreamRunner {
  return async (prompt, schema) => {
    const out = await run("claude", claudeArgs(options.model, schema), prompt, options);
    const envelope = JSON.parse(out) as {
      is_error?: boolean;
      result?: string;
      structured_output?: unknown;
    };
    if (envelope.is_error)
      throw new Error(`claude reported an error: ${String(envelope.result).slice(0, 300)}`);
    if (envelope.structured_output !== undefined) return JSON.stringify(envelope.structured_output);
    return envelope.result ?? "";
  };
}

/** Argument list for `codex exec`; exported for tests. */
export function codexArgs(model: string, cwd: string, schemaPath: string, outPath: string) {
  return [
    "exec",
    "--output-schema",
    schemaPath,
    "--output-last-message",
    outPath,
    // Codex cannot disable its shell tool; the read-only sandbox bounds it.
    "--sandbox",
    "read-only",
    // Skip the user's config.toml (MCP servers, hooks, profiles); auth still comes from CODEX_HOME.
    "--ignore-user-config",
    // And explicitly no MCP servers, in case config is loaded from elsewhere.
    "-c",
    "mcp_servers={}",
    "--ephemeral",
    "--skip-git-repo-check",
    "--color",
    "never",
    "--cd",
    cwd,
    ...(model ? ["--model", model] : []),
    "-",
  ];
}

/** `codex exec` headless: the final message is written to a temp file. */
export function codexRunner(options: RunnerOptions): DreamRunner {
  return async (prompt, schema) => {
    const dir = mkdtempSync(join(tmpdir(), "clanker-dream-"));
    try {
      const schemaPath = join(dir, "schema.json");
      const outPath = join(dir, "out.txt");
      writeFileSync(schemaPath, JSON.stringify(schema));
      await run(
        "codex",
        codexArgs(options.model, options.cwd, schemaPath, outPath),
        prompt,
        options,
      );
      return readFileSync(outPath, "utf8");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** Agent defined inline for dream runs: one step, every tool and permission denied. */
export const OPENCODE_AGENT = "clanker-dream";
export const OPENCODE_CONFIG = JSON.stringify({
  agents: {
    [OPENCODE_AGENT]: {
      mode: "primary",
      steps: 1,
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
    },
  },
});

/** Argument list for `opencode run`; exported for tests. `model` is provider/model[#variant]. */
export function opencodeArgs(model: string) {
  return [
    "run",
    // A private server started with our env (config, hooks disabled), not the user's background service.
    "--standalone",
    "--archived",
    "--agent",
    OPENCODE_AGENT,
    "--format",
    "json",
    ...(model ? ["--model", model] : []),
  ];
}

/** Reply text from `opencode run --format json` output (one JSON event per line). */
export function opencodeText(out: string) {
  let text = "";
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    const event = JSON.parse(line) as { type?: string; part?: { text?: string }; error?: unknown };
    if (event.type === "error")
      throw new Error(`opencode reported an error: ${JSON.stringify(event.error).slice(0, 300)}`);
    if (event.type === "text") text += event.part?.text ?? "";
  }
  return text;
}

/**
 * `opencode run` headless. OpenCode has no structured-output flag, so the schema
 * goes in the prompt and the dream/check parsers validate the reply.
 */
export function opencodeRunner(options: RunnerOptions): DreamRunner {
  return async (prompt, schema) => {
    const out = await run(
      "opencode",
      opencodeArgs(options.model),
      `${prompt}\n\nReply with only one JSON object matching this JSON Schema, no other text:\n${JSON.stringify(schema)}`,
      {
        ...options,
        env: { ...(options.env ?? process.env), OPENCODE_CONFIG_CONTENT: OPENCODE_CONFIG },
      },
    );
    return opencodeText(out);
  };
}

export function createRunner(agent: DreamAgent, options: RunnerOptions): DreamRunner {
  if (agent === "claude") return claudeRunner(options);
  if (agent === "codex") return codexRunner(options);
  return opencodeRunner(options);
}
