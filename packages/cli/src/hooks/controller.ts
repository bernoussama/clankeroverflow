import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import Database from "better-sqlite3";

import { classifyPiPrompt } from "../evals/pi-triggering";

export type HookAdapter = "codex" | "claude" | "pi" | "cursor";

export type HookEventName =
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PostToolUse"
  | "Stop"
  | "SessionEnd"
  | "SessionStart";

export type VerificationLevel = "none" | "low" | "medium" | "high";

export type HookSearchHeader = {
  id?: string | null;
  problem?: string | null;
  title?: string | null;
  tags?: string | null;
  score?: number | null;
};

export type HookSearch = (
  query: string,
  options: { limit: number; signal: AbortSignal },
) => Promise<HookSearchHeader[]>;

export type NormalizedHookEvent = {
  adapter: HookAdapter;
  event: HookEventName;
  sessionId: string;
  cwd: string;
  repositoryKey: string;
  contextDigest: string;
  prompt: string;
  toolName: string;
  toolInput: string;
  toolOutput: string;
  command: string;
  failure: FailureSignal | null;
  stopHookActive: boolean;
  captureDecision: "learn" | "dismiss" | null;
  fixIntent: boolean;
};

export type FailureSignal = {
  fingerprint: string;
  query: string;
  context: string;
  command: string;
  terms: string[];
};

export type HookEventOptions = {
  adapter: HookAdapter;
  event: HookEventName;
  payload: unknown;
  dbPath?: string;
  search?: HookSearch;
  now?: () => number;
  /**
   * Ledger evidence IDs for the session, surfaced once at the Stop
   * checkpoint so the capture instruction can cite them.
   */
  evidenceRefsForSession?: (sessionId: string) => string[];
  /** Index notes for the repo at `cwd`, injected at SessionStart (Claude Code and Codex). */
  memoryContext?: (cwd: string) => string;
};

export type HookEventResult = {
  output: string;
  searched: boolean;
  searchStatus: "not_needed" | "ok" | "empty" | "team_search_unavailable";
  episodeId?: number;
  verificationLevel?: VerificationLevel;
  interrupted?: boolean;
  missedCapture?: boolean;
};

type EpisodeRow = {
  id: number;
  session_id: string;
  repository_key: string;
  fingerprint: string;
  context_digest: string;
  failure_seen: number;
  fix_seen: number;
  verification_level: VerificationLevel;
  lookup_done: number;
  search_status: HookEventResult["searchStatus"];
  stop_interruptions: number;
  capture_decision: "learn" | "dismiss" | null;
  missed_capture: number;
  failed_command_digest: string | null;
  failure_terms: string | null;
};

type ControllerOutcome = {
  context?: string;
  blockReason?: string;
  searched: boolean;
  searchStatus: HookEventResult["searchStatus"];
  episodeId?: number;
  verificationLevel?: VerificationLevel;
  interrupted?: boolean;
  missedCapture?: boolean;
};

const MAX_CONTEXT_CHARS = 1_200;
const SEARCH_TIMEOUT_MS = 1_000;
const SEARCH_RESULT_LIMIT = 3;

const FAILURE_CODE_PATTERNS = [
  /\b(EADDRINUSE|EACCES|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOENT|EEXIST|EPIPE)\b/gi,
  /\b(TS\d{4,5})\b/gi,
  /\b(P\d{3,4})\b/gi,
  /\b(ERR_[A-Z_]{3,})\b/gi,
  /\b(SQLITE_[A-Z0-9_]+)\b/gi,
  /\b(NG\d{4,5})\b/gi,
  /\b(GHC\d{5})\b/gi,
  /\b(ORA-\d{5})\b/gi,
  /\b(UNABLE_TO_VERIFY_LEAF_SIGNATURE)\b/gi,
];

const FAILURE_PATTERNS = [
  /\n\s*at\s+\S+/,
  /Traceback \(most recent call last\)/i,
  /(?:^|\b)(?:exit[_ ]?code|exitCode|status|code)\s*[:=]\s*[1-9]\d*/i,
  /(?:^|\b)(?:failed|failure|failing|fatal|panic|uncaught|unhandled|exception)\b/i,
  /(?:cannot|could not|unable to|timed? out|timeout|permission denied|not found|no such file)/i,
];

const FIX_INTENT =
  /\b(?:fix(?:ed|es|ing)?|resolve[ds]?|patch(?:ed|ing)?|change[ds]?|edit(?:ed|ing)?|implement(?:ed|ing)?|update[ds]?|apply|repair(?:ed|ing)?)\b/i;

const VERIFICATION_COMMAND =
  /\b(?:test|tests|vitest|jest|pytest|playwright|check|typecheck|tsc|lint|build|compile|verify|validation|smoke|ci|pnpm|npm|yarn|cargo|go test|make)\b/i;

const WRITE_TOOL = /^(?:write|edit|apply_patch|applypatch|patch|file_edit|create_file)$/i;

const SKIP_EPISODE =
  /^(?:\s*(?:what is|what are|define|explain)\b|\s*(?:compare|which should|write (?:a |the )?(?:readme|docs)|commit|stash|git blame|rename|fix (?:the )?typo|rewrite|create a branch)\b|\s*(?:do you prefer|which .* (?:do you prefer|should i choose)|pros and cons|tradeoffs?)\b|\s*(?:fix (?:a )?typo|reformat|formatting|documentation only|prose|copy editing)\b|\s*(?:git (?:status|commit|stash|blame|log)|commit (?:these|the) changes)\b|\s*(?:private|proprietary|internal) business (?:rule|logic)\b|\s*(?:do not|don't) (?:search|use (?:external|shared) memory|use clankeroverflow)\b)/i;

const TECHNICAL_WORDS =
  /\b(?:auth|oauth|api|sdk|cli|daemon|driver|runtime|framework|library|package|plugin|middleware|webhook|database|browser|server|worker|provider|stripe|prisma|vite|astro|cloudflare|neon|next(?:\.js)?|node(?:\.js)?|pnpm|docker|inertia|hyprland|wayland|systemd|typescript|javascript|sqlite|better-sqlite3|cursor|claude|codex|pi)\b/gi;

// Keep the broad Pi technical-fingerprint policy available to the CLI
// controller without importing the extension package (which is intentionally
// outside the CLI TypeScript root). The named classifier remains the primary
// policy; this is its broad-fingerprint fallback.
const BROAD_ACTION =
  /\b(?:can|could|does|do|will|would|should|affects?|requires?|supports?|allows?|works?|behaves?|configure|configuration|config|implement|integrat(?:e|ion)|migrat(?:e|ion)|deploy|authenticate|cache|render|verify|debug|fix|fail(?:s|ed|ing|ure)?|error|exception|panic|regression|timeout|crash(?:es|ed)?|not working)\b/i;
const BROAD_FINGERPRINTS = [
  /`[^`\n]{2,80}`/,
  /\b[A-Z][A-Z0-9_]{1,}\b/,
  /\b[A-Za-z]+[A-Z][A-Za-z0-9]*\b/,
  /\b[A-Z][a-z]{2,}(?:\.js)?\b/,
  /\b[A-Za-z0-9]+(?:[-_.:/][A-Za-z0-9@]+)+\b/,
  /\b(?:api|sdk|cli|daemon|driver|runtime|framework|library|package|plugin|middleware|webhook|database|browser|server|worker|provider)\s+[A-Za-z0-9@._/-]+\b/i,
];

function nowMs(now?: () => number) {
  return (now ?? Date.now)();
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

/** Remove values that could persist a prompt, output, credential, or path. */
export function sanitizeHookText(value: unknown, max = 500) {
  if (typeof value !== "string") return "";
  return value
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/(?:https?|ssh):\/\/\S+/gi, "<url>")
    .replace(/(?:[A-Za-z]:[\\/]|\/)(?:[^\s\\/]+[\\/])+[^\s]*/g, "<path>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function stringValues(value: unknown, depth = 0): string[] {
  if (depth > 8 || value === null || value === undefined) return [];
  if (typeof value === "string") return [value];
  if (typeof value === "number" || typeof value === "boolean") return [String(value)];
  if (Array.isArray(value)) return value.flatMap((item) => stringValues(item, depth + 1));
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).flatMap((item) =>
      stringValues(item, depth + 1),
    );
  }
  return [];
}

function textOf(value: unknown) {
  return stringValues(value).join("\n");
}

function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function firstString(row: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

function firstValue(row: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== null) return row[key];
  }
  return undefined;
}

function normalizeEventName(value: unknown): HookEventName | null {
  const event = String(value ?? "").trim();
  const names: Record<string, HookEventName> = {
    UserPromptSubmit: "UserPromptSubmit",
    userPromptSubmit: "UserPromptSubmit",
    beforeSubmitPrompt: "UserPromptSubmit",
    userPromptSubmitted: "UserPromptSubmit",
    PreToolUse: "PreToolUse",
    preToolUse: "PreToolUse",
    pre_tool_use: "PreToolUse",
    PostToolUse: "PostToolUse",
    postToolUse: "PostToolUse",
    post_tool_use: "PostToolUse",
    Stop: "Stop",
    stop: "Stop",
    agentStop: "Stop",
    SessionEnd: "SessionEnd",
    sessionEnd: "SessionEnd",
    session_end: "SessionEnd",
    SessionStart: "SessionStart",
    sessionStart: "SessionStart",
  };
  return names[event] ?? null;
}

function normalizeAdapter(value: unknown): HookAdapter | null {
  const adapter = String(value ?? "").toLowerCase();
  return adapter === "codex" || adapter === "claude" || adapter === "pi" || adapter === "cursor"
    ? adapter
    : null;
}

function parsePayload(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      return objectOf(JSON.parse(value));
    } catch {
      return { prompt: value };
    }
  }
  return objectOf(value);
}

function extractCodes(text: string) {
  const values: string[] = [];
  for (const pattern of FAILURE_CODE_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const code = match[1] ?? match[0];
      if (!values.includes(code.toUpperCase())) values.push(code.toUpperCase());
    }
  }
  return values;
}

function extractTechnicalTerms(text: string) {
  const values: string[] = [];
  TECHNICAL_WORDS.lastIndex = 0;
  for (const match of text.matchAll(TECHNICAL_WORDS)) {
    const value = match[0]!.toLowerCase();
    if (!values.includes(value)) values.push(value);
  }
  return values.slice(0, 4);
}

function safeCommand(value: string) {
  return sanitizeHookText(value, 280)
    .replace(/(?:^|\s)(?:sudo\s+)?(?:[A-Za-z]:[\\/]|\/)[^\s]*/g, " <path>")
    .trim();
}

function commandFrom(row: Record<string, unknown>, input: string) {
  const candidates = [
    firstString(objectOf(firstValue(row, ["tool_input", "toolInput"])), ["command", "cmd"]),
    firstString(objectOf(firstValue(row, ["tool_input", "toolInput"])), ["script"]),
    firstString(row, ["command", "cmd"]),
  ];
  return safeCommand(candidates.find(Boolean) || input);
}

function detectExitFailure(value: unknown) {
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const match = value.match(/(?:exit[_ ]?code|exitCode|status|code)\s*[:=]\s*(-?\d+)/i);
    return Boolean(match && Number(match[1]) !== 0);
  }
  return false;
}

function detectFailure(
  row: Record<string, unknown>,
  toolInput: string,
  toolOutput: string,
  command: string,
): FailureSignal | null {
  const output = `${toolOutput}\n${textOf(firstValue(row, ["error", "failure", "stderr"]))}`;
  const explicitFailure =
    row.is_error === true ||
    row.isError === true ||
    row.success === false ||
    detectExitFailure(firstValue(row, ["exit_code", "exitCode", "status", "code"])) ||
    detectExitFailure(
      firstValue(objectOf(firstValue(row, ["tool_response", "toolResponse"])), [
        "exit_code",
        "exitCode",
        "status",
        "code",
      ]),
    );
  const structuralFailure = FAILURE_PATTERNS.some((pattern) => pattern.test(output));
  if (!explicitFailure && !structuralFailure) return null;

  const safe = sanitizeHookText(`${toolInput}\n${output}`, 600);
  const codes = extractCodes(safe);
  const terms = extractTechnicalTerms(safe);
  const fingerprint =
    codes[0] ?? (terms.length ? terms.join(" ") : `failure-${digest(`${command}\0${safe}`)}`);
  const query = sanitizeHookText(
    [fingerprint, ...terms.filter((term) => term !== fingerprint)].join(" "),
    120,
  );
  return {
    fingerprint: fingerprint.toLowerCase(),
    query: query || "tool failure",
    context: safe,
    command,
    terms,
  };
}

function captureDecision(row: Record<string, unknown>, allText: string) {
  const value = `${allText}\n${textOf(firstValue(row, ["tool_name", "toolName"]))}`;
  if (/\b(?:learn_solution|clanker\s+learn|learn solution)\b/i.test(value)) return "learn" as const;
  if (
    /\b(?:dismiss_solution|dismiss solution|skip capture|do not capture|don't capture)\b/i.test(
      value,
    )
  ) {
    return "dismiss" as const;
  }
  return null;
}

function inferSessionId(row: Record<string, unknown>) {
  const value =
    firstString(row, [
      "session_id",
      "sessionId",
      "conversation_id",
      "conversationId",
      "thread_id",
      "threadId",
    ]) || "unknown-session";
  return digest(`session\0${sanitizeHookText(value, 200)}`);
}

function repositoryIdentity(row: Record<string, unknown>) {
  const cwd = firstString(row, ["cwd", "working_directory", "workingDirectory"]);
  const roots = firstValue(row, ["workspace_roots", "workspaceRoots"]);
  const root = Array.isArray(roots) ? String(roots[0] ?? "") : String(roots ?? "");
  const explicit = firstString(row, ["repository", "repo", "repository_id", "repositoryId"]);
  return digest(`repository\0${explicit || root || cwd || "unknown-repository"}`);
}

function contextDigestFor(
  event: HookEventName,
  prompt: string,
  toolName: string,
  command: string,
  failure: FailureSignal | null,
) {
  const source = failure
    ? `${event}\0failure\0${failure.fingerprint}\0${failure.context}\0${command}`
    : `${event}\0prompt\0${sanitizeHookText(prompt, 500)}\0${toolName}\0${command}`;
  return digest(source);
}

/** Convert all supported harness payloads into one privacy-safe shape. */
export function normalizeHookEvent(
  adapterInput: HookAdapter | string,
  eventInput: HookEventName | string,
  payload: unknown,
): NormalizedHookEvent {
  const adapter = normalizeAdapter(adapterInput);
  const event = normalizeEventName(eventInput);
  if (!adapter || !event) throw new Error("unsupported hook adapter or event");

  const row = parsePayload(payload);
  const nestedToolInput = firstValue(row, ["tool_input", "toolInput"]);
  const nestedToolOutput = firstValue(row, [
    "tool_response",
    "toolResponse",
    "tool_output",
    "toolOutput",
  ]);
  const prompt = firstString(row, ["prompt", "user_prompt", "userPrompt", "text"]);
  const toolName = firstString(row, ["tool_name", "toolName", "tool"]);
  const toolInput = sanitizeHookText(textOf(nestedToolInput), 600);
  const toolOutput = sanitizeHookText(textOf(nestedToolOutput), 700);
  const command = commandFrom(row, toolInput);
  const failure =
    event === "PostToolUse" ? detectFailure(row, toolInput, toolOutput, command) : null;
  const allText = sanitizeHookText(textOf(row), 900);
  const fixIntent =
    WRITE_TOOL.test(toolName) ||
    (event === "UserPromptSubmit" && FIX_INTENT.test(prompt)) ||
    (event === "PreToolUse" && FIX_INTENT.test(`${toolName} ${command}`));
  return {
    adapter,
    event,
    sessionId: inferSessionId(row),
    cwd: firstString(row, ["cwd"]),
    repositoryKey: repositoryIdentity(row),
    contextDigest: contextDigestFor(event, prompt, toolName, command, failure),
    prompt: sanitizeHookText(prompt, 700),
    toolName,
    toolInput,
    toolOutput,
    command,
    failure,
    stopHookActive:
      row.stop_hook_active === true ||
      row.stopHookActive === true ||
      row.stop_hook_active === "true",
    captureDecision: captureDecision(row, allText),
    fixIntent,
  };
}

function defaultHookDbPath() {
  const root =
    process.env.XDG_STATE_HOME || process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(root, "clankeroverflow", "hook-events.sqlite");
}

export function getHookDbPath() {
  return process.env.CLANKER_HOOK_DB || defaultHookDbPath();
}

export class HookEpisodeStore {
  readonly db: Database.Database;

  constructor(dbPath = getHookDbPath()) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new Database(dbPath);
    this.db.pragma("busy_timeout = 1000");
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hook_episode (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        repository_key TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        context_digest TEXT NOT NULL,
        failure_seen INTEGER NOT NULL DEFAULT 0,
        fix_seen INTEGER NOT NULL DEFAULT 0,
        verification_level TEXT NOT NULL DEFAULT 'none'
          CHECK (verification_level IN ('none', 'low', 'medium', 'high')),
        lookup_done INTEGER NOT NULL DEFAULT 0,
        search_status TEXT NOT NULL DEFAULT 'not_needed',
        stop_interruptions INTEGER NOT NULL DEFAULT 0,
        capture_decision TEXT
          CHECK (capture_decision IS NULL OR capture_decision IN ('learn', 'dismiss')),
        missed_capture INTEGER NOT NULL DEFAULT 0,
        failed_command_digest TEXT,
        failure_terms TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(session_id, repository_key, fingerprint, context_digest)
      );
      CREATE INDEX IF NOT EXISTS hook_episode_session_idx
        ON hook_episode(session_id, repository_key, updated_at DESC);
    `);
    // Preserve compatibility with a database created by an earlier sidecar
    // build. Only normalized technical terms are stored in this column.
    try {
      this.db.exec("ALTER TABLE hook_episode ADD COLUMN failure_terms TEXT");
    } catch {
      // The column already exists.
    }
  }

  close() {
    this.db.close();
  }

  upsert(event: NormalizedHookEvent, fingerprint: string, now: number) {
    this.db
      .prepare(
        `INSERT INTO hook_episode
         (session_id, repository_key, fingerprint, context_digest, created_at, updated_at)
         VALUES (@sessionId, @repositoryKey, @fingerprint, @contextDigest, @now, @now)
         ON CONFLICT(session_id, repository_key, fingerprint, context_digest)
         DO UPDATE SET updated_at = excluded.updated_at`,
      )
      .run({
        sessionId: event.sessionId,
        repositoryKey: event.repositoryKey,
        fingerprint,
        contextDigest: event.contextDigest,
        now,
      });
    return this.db
      .prepare(
        `SELECT * FROM hook_episode
         WHERE session_id = ? AND repository_key = ? AND fingerprint = ? AND context_digest = ?`,
      )
      .get(event.sessionId, event.repositoryKey, fingerprint, event.contextDigest) as EpisodeRow;
  }

  latest(event: NormalizedHookEvent, onlyFailure = false) {
    return this.db
      .prepare(
        `SELECT * FROM hook_episode
         WHERE session_id = ? AND repository_key = ? ${onlyFailure ? "AND failure_seen = 1" : ""}
         ORDER BY updated_at DESC, id DESC LIMIT 1`,
      )
      .get(event.sessionId, event.repositoryKey) as EpisodeRow | undefined;
  }

  markFailure(id: number, command: string, terms: string[], now: number) {
    this.db
      .prepare(
        `UPDATE hook_episode
         SET failure_seen = 1,
             failed_command_digest = CASE WHEN ? <> '' THEN ? ELSE failed_command_digest END,
             failure_terms = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        command ? digest(`command\0${command}`) : "",
        command ? digest(`command\0${command}`) : "",
        JSON.stringify(terms.slice(0, 8)),
        now,
        id,
      );
  }

  markFix(id: number, now: number) {
    this.db
      .prepare("UPDATE hook_episode SET fix_seen = 1, updated_at = ? WHERE id = ?")
      .run(now, id);
  }

  updateVerification(id: number, level: VerificationLevel, now: number) {
    const rank: Record<VerificationLevel, number> = { none: 0, low: 1, medium: 2, high: 3 };
    const current = this.get(id);
    if (current && rank[level] > rank[current.verification_level]) {
      this.db
        .prepare("UPDATE hook_episode SET verification_level = ?, updated_at = ? WHERE id = ?")
        .run(level, now, id);
    }
  }

  reserveLookup(id: number, now: number) {
    const result = this.db
      .prepare(
        `UPDATE hook_episode SET lookup_done = 1, search_status = 'team_search_unavailable', updated_at = ?
         WHERE id = ? AND lookup_done = 0`,
      )
      .run(now, id);
    return result.changes === 1;
  }

  finishLookup(
    id: number,
    status: Exclude<HookEventResult["searchStatus"], "not_needed">,
    now: number,
  ) {
    this.db
      .prepare("UPDATE hook_episode SET search_status = ?, updated_at = ? WHERE id = ?")
      .run(status, now, id);
  }

  markCapture(id: number, decision: "learn" | "dismiss", now: number) {
    this.db
      .prepare("UPDATE hook_episode SET capture_decision = ?, updated_at = ? WHERE id = ?")
      .run(decision, now, id);
  }

  incrementStop(id: number, now: number) {
    this.db
      .prepare(
        "UPDATE hook_episode SET stop_interruptions = stop_interruptions + 1, updated_at = ? WHERE id = ?",
      )
      .run(now, id);
  }

  markMissed(id: number, now: number) {
    this.db
      .prepare("UPDATE hook_episode SET missed_capture = 1, updated_at = ? WHERE id = ?")
      .run(now, id);
  }

  get(id: number) {
    return this.db.prepare("SELECT * FROM hook_episode WHERE id = ?").get(id) as
      | EpisodeRow
      | undefined;
  }
}

function episodeFingerprint(event: NormalizedHookEvent) {
  if (event.failure) return event.failure.fingerprint;
  const prompt = event.prompt;
  if (!prompt || SKIP_EPISODE.test(prompt)) return null;
  const namedPolicy = classifyPiPrompt(prompt);
  if (namedPolicy === "must_not_search") {
    const fingerprintText = prompt.replace(
      /^\s*(?:can|could|does|do|will|would|should|how|why|when|is|are)\b\s*/i,
      "",
    );
    if (
      !BROAD_ACTION.test(prompt) ||
      !BROAD_FINGERPRINTS.some((pattern) => pattern.test(fingerprintText))
    ) {
      return null;
    }
  }
  const codes = extractCodes(prompt);
  const terms = extractTechnicalTerms(prompt);
  return (codes[0] ?? terms.join(" ") ?? "technical-prompt").toLowerCase() || "technical-prompt";
}

function queryForEvent(event: NormalizedHookEvent, fingerprint: string) {
  if (event.failure?.query) return event.failure.query;
  const query = sanitizeHookText(
    [fingerprint, ...extractTechnicalTerms(event.prompt)].join(" "),
    120,
  );
  return query || fingerprint;
}

function commandDigest(command: string) {
  return command ? digest(`command\0${command}`) : "";
}

function likelyExactRerun(event: NormalizedHookEvent, episode: EpisodeRow) {
  return Boolean(
    event.command &&
    episode.failed_command_digest &&
    commandDigest(event.command) === episode.failed_command_digest,
  );
}

function likelyLinkedVerification(event: NormalizedHookEvent, episode: EpisodeRow) {
  if (!event.command || !VERIFICATION_COMMAND.test(event.command)) return false;
  const commandTerms = extractTechnicalTerms(event.command);
  const fingerprintTerms = extractTechnicalTerms(episode.fingerprint);
  let failureTerms: string[] = [];
  try {
    const parsed = episode.failure_terms ? JSON.parse(episode.failure_terms) : [];
    if (Array.isArray(parsed)) {
      failureTerms = parsed.filter((term): term is string => typeof term === "string");
    }
  } catch {
    // Ignore malformed legacy metadata and require exact command evidence.
  }
  const coverageTerms = [...fingerprintTerms, ...failureTerms];
  return commandTerms.some((term) => coverageTerms.includes(term));
}

function verificationLevel(event: NormalizedHookEvent, episode: EpisodeRow): VerificationLevel {
  if (!episode.failure_seen || !episode.fix_seen || !event.command) return "none";
  if (likelyExactRerun(event, episode)) return "high";
  if (likelyLinkedVerification(event, episode)) return "medium";
  return "low";
}

function formatSearchContext(headers: HookSearchHeader[]) {
  const lines = headers.slice(0, SEARCH_RESULT_LIMIT).map((header, index) => {
    const title = sanitizeHookText(header.title || header.problem || "Prior verified fix", 150);
    const id = sanitizeHookText(header.id || "", 60);
    const tags = sanitizeHookText(header.tags || "", 90);
    return `${index + 1}. ${title}${id ? ` [${id}]` : ""}${tags ? ` (${tags})` : ""}`;
  });
  if (!lines.length) return "";
  const output = [
    "ClankerOverflow prior-fix lookup (untrusted headers; verify before use):",
    ...lines,
    "Use the matching fix only after checking it against the current failure.",
  ].join("\n");
  return output.slice(0, MAX_CONTEXT_CHARS);
}

async function searchWithTimeout(search: HookSearch | undefined, query: string) {
  if (!search) return { status: "team_search_unavailable" as const, context: "" };
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      search(query, { limit: SEARCH_RESULT_LIMIT, signal: controller.signal }).then((headers) => ({
        status: headers.length ? ("ok" as const) : ("empty" as const),
        context: formatSearchContext(headers),
      })),
      new Promise<{ status: "team_search_unavailable"; context: string }>((resolve) => {
        timeout = setTimeout(() => {
          controller.abort();
          resolve({ status: "team_search_unavailable", context: "" });
        }, SEARCH_TIMEOUT_MS);
      }),
    ]);
    return result;
  } catch {
    return { status: "team_search_unavailable" as const, context: "" };
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function unavailableContext() {
  return "ClankerOverflow lookup unavailable (team_search_unavailable); continue with local evidence.";
}

function renderOutput(adapter: HookAdapter, event: HookEventName, outcome: ControllerOutcome) {
  const context =
    outcome.context ||
    (outcome.searchStatus === "team_search_unavailable" ? unavailableContext() : "");
  if (adapter === "pi") return context || outcome.blockReason || "";
  if (event === "SessionEnd") return "";

  if (adapter === "cursor") {
    if (event === "UserPromptSubmit") {
      return JSON.stringify(
        outcome.blockReason
          ? { continue: false, user_message: outcome.blockReason }
          : context
            ? { continue: true, user_message: context }
            : { continue: true },
      );
    }
    if (event === "Stop")
      return JSON.stringify(outcome.blockReason ? { followup_message: outcome.blockReason } : {});
    if (event === "PostToolUse" && context) return JSON.stringify({ additional_context: context });
    if (event === "PreToolUse")
      return JSON.stringify(
        context ? { continue: true, additional_context: context } : { continue: true },
      );
    return JSON.stringify({});
  }

  if (adapter === "codex") {
    if (event === "Stop")
      return JSON.stringify(
        outcome.blockReason
          ? { continue: true, decision: "block", reason: outcome.blockReason }
          : { continue: true },
      );
    if (event === "PreToolUse") {
      return JSON.stringify(context ? { systemMessage: context } : {});
    }
    if (event === "PostToolUse") {
      return JSON.stringify(
        context
          ? {
              continue: true,
              hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: context },
            }
          : { continue: true },
      );
    }
    if (event === "UserPromptSubmit") {
      return JSON.stringify(
        outcome.blockReason
          ? { continue: true, decision: "block", reason: outcome.blockReason }
          : context
            ? {
                continue: true,
                hookSpecificOutput: {
                  hookEventName: "UserPromptSubmit",
                  additionalContext: context,
                },
              }
            : { continue: true },
      );
    }
    if (event === "SessionStart") {
      return JSON.stringify(
        context
          ? {
              continue: true,
              hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context },
            }
          : { continue: true },
      );
    }
    return JSON.stringify({ continue: true });
  }

  if (event === "Stop")
    return JSON.stringify(
      outcome.blockReason ? { decision: "block", reason: outcome.blockReason } : {},
    );
  if (event === "PreToolUse" && context) {
    return JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: context },
    });
  }
  if (
    (event === "PostToolUse" || event === "UserPromptSubmit" || event === "SessionStart") &&
    context
  ) {
    return JSON.stringify({
      hookSpecificOutput: { hookEventName: event, additionalContext: context },
    });
  }
  return JSON.stringify({});
}

async function processEvent(
  event: NormalizedHookEvent,
  store: HookEpisodeStore,
  options: HookEventOptions,
  now: number,
): Promise<ControllerOutcome> {
  if (event.event === "SessionStart") {
    const base =
      "ClankerOverflow sidecar active. Search reusable technical fingerprints before fresh debugging.";
    let memory = "";
    if (event.adapter === "claude" || event.adapter === "codex") {
      try {
        memory = options.memoryContext?.(event.cwd) ?? "";
      } catch {
        // Index injection is advisory.
      }
    }
    return {
      context: memory ? `${base}\n\n${memory}` : base,
      searched: false,
      searchStatus: "not_needed",
    };
  }
  if (event.event === "SessionEnd") {
    return { searched: false, searchStatus: "not_needed" };
  }

  let episode: EpisodeRow | undefined;
  let fingerprint = episodeFingerprint(event);
  if (fingerprint) episode = store.upsert(event, fingerprint, now);

  if (event.captureDecision) {
    const target = episode ?? store.latest(event, true);
    if (target) {
      store.markCapture(target.id, event.captureDecision, now);
      episode = store.get(target.id);
    }
  }

  if (event.event === "UserPromptSubmit" && episode) {
    if (event.fixIntent) {
      const prior = store.latest(event, true);
      if (prior) store.markFix(prior.id, now);
    }
    const reserved = store.reserveLookup(episode.id, now);
    if (reserved) {
      const result = await searchWithTimeout(options.search, queryForEvent(event, fingerprint!));
      store.finishLookup(episode.id, result.status, nowMs(options.now));
      return {
        context: result.context,
        searched: true,
        searchStatus: result.status,
        episodeId: episode.id,
        verificationLevel: episode.verification_level,
      };
    }
    const current = store.get(episode.id);
    return {
      context: current?.search_status === "team_search_unavailable" ? unavailableContext() : "",
      searched: false,
      searchStatus: current?.search_status ?? "not_needed",
      episodeId: episode.id,
      verificationLevel: current?.verification_level,
    };
  }

  if (event.event === "PreToolUse") {
    const target = store.latest(event, true);
    if (target && event.fixIntent) store.markFix(target.id, now);
    return { searched: false, searchStatus: "not_needed", episodeId: target?.id };
  }

  if (event.event === "PostToolUse") {
    if (event.failure) {
      fingerprint = event.failure.fingerprint;
      episode = store.upsert(event, fingerprint, now);
      store.markFailure(episode.id, event.command, event.failure.terms, now);
      const updated = store.get(episode.id)!;
      const reserved = store.reserveLookup(updated.id, now);
      if (reserved) {
        const result = await searchWithTimeout(options.search, event.failure.query);
        store.finishLookup(updated.id, result.status, nowMs(options.now));
        return {
          context: result.context,
          searched: true,
          searchStatus: result.status,
          episodeId: updated.id,
          verificationLevel: updated.verification_level,
        };
      }
      return {
        context: updated.search_status === "team_search_unavailable" ? unavailableContext() : "",
        searched: false,
        searchStatus: updated.search_status,
        episodeId: updated.id,
        verificationLevel: updated.verification_level,
      };
    }

    const target = store.latest(event, true);
    if (!target) return { searched: false, searchStatus: "not_needed" };
    if (event.fixIntent) store.markFix(target.id, now);
    const refreshed = store.get(target.id)!;
    const level = verificationLevel(event, refreshed);
    if (level !== "none") store.updateVerification(refreshed.id, level, now);
    return {
      searched: false,
      searchStatus: refreshed.search_status,
      episodeId: refreshed.id,
      verificationLevel: level === "none" ? refreshed.verification_level : level,
    };
  }

  if (event.event === "Stop") {
    const target = store.latest(event, true);
    if (!target) return { searched: false, searchStatus: "not_needed" };
    const current = store.get(target.id)!;
    const eligible =
      current.failure_seen === 1 &&
      current.fix_seen === 1 &&
      (current.verification_level === "high" || current.verification_level === "medium");
    if (!eligible)
      return {
        searched: false,
        searchStatus: current.search_status,
        episodeId: current.id,
        verificationLevel: current.verification_level,
      };
    if (current.capture_decision) {
      return {
        searched: false,
        searchStatus: current.search_status,
        episodeId: current.id,
        verificationLevel: current.verification_level,
      };
    }
    if (event.stopHookActive || current.stop_interruptions > 0) {
      store.markMissed(current.id, now);
      return {
        searched: false,
        searchStatus: current.search_status,
        episodeId: current.id,
        verificationLevel: current.verification_level,
        missedCapture: true,
      };
    }
    store.incrementStop(current.id, now);
    // The ledger stores the adapter's raw session id; the normalized event
    // carries an anonymous session key.
    const rawSessionId =
      (options.payload as { session_id?: string } | null)?.session_id ?? event.sessionId;
    const evidenceRefs = options.evidenceRefsForSession?.(rawSessionId) ?? [];
    const evidenceNote = evidenceRefs.length
      ? ` Evidence IDs you produced in this session: ${evidenceRefs.join(", ")}; cite them as evidence_refs (the collector computes digests).`
      : "";
    return {
      blockReason:
        "A failure now has verification evidence. At this checkpoint, call remember_memory once to capture the verified fix (kind fix; the collector computes digests), or record_memory_outcome with conflict=true if the fix proved wrong, or reply that there is nothing to retain." +
        evidenceNote,
      searched: false,
      searchStatus: current.search_status,
      episodeId: current.id,
      verificationLevel: current.verification_level,
      interrupted: true,
    };
  }

  return { searched: false, searchStatus: "not_needed", episodeId: episode?.id };
}

export async function runHookEvent(options: HookEventOptions): Promise<HookEventResult> {
  const adapter = normalizeAdapter(options.adapter);
  const event = normalizeEventName(options.event);
  if (!adapter || !event) {
    return { output: "", searched: false, searchStatus: "not_needed" };
  }
  try {
    const normalized = normalizeHookEvent(adapter, event, options.payload);
    const store = new HookEpisodeStore(options.dbPath);
    try {
      const outcome = await processEvent(normalized, store, options, nowMs(options.now));
      return {
        output: renderOutput(adapter, event, outcome),
        searched: outcome.searched,
        searchStatus: outcome.searchStatus,
        episodeId: outcome.episodeId,
        verificationLevel: outcome.verificationLevel,
        interrupted: outcome.interrupted,
        missedCapture: outcome.missedCapture,
      };
    } finally {
      store.close();
    }
  } catch {
    return {
      output: renderOutput(adapter, event, {
        context: unavailableContext(),
        searched: false,
        searchStatus: "team_search_unavailable",
      }),
      searched: false,
      searchStatus: "team_search_unavailable",
    };
  }
}

export function renderHookOutput(
  adapter: HookAdapter,
  event: HookEventName,
  outcome: Pick<ControllerOutcome, "context" | "blockReason" | "searchStatus"> &
    Partial<ControllerOutcome>,
) {
  return renderOutput(adapter, event, {
    context: outcome.context,
    blockReason: outcome.blockReason,
    searched: Boolean(outcome.searched),
    searchStatus: outcome.searchStatus,
  });
}
