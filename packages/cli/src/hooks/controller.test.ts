import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runHookEvent } from "./controller.js";

const temporaryDirectories: string[] = [];

function databasePath() {
  const directory = mkdtempSync(join(tmpdir(), "clankeroverflow-hooks-"));
  temporaryDirectories.push(directory);
  return join(directory, "episodes.sqlite");
}

function promptPayload(prompt: string, sessionId = "session-a") {
  return { session_id: sessionId, cwd: "/repo/project", prompt };
}

function failurePayload(
  command: string,
  sessionId = "session-a",
  output = "TS2322: type mismatch",
) {
  return {
    session_id: sessionId,
    cwd: "/repo/project",
    tool_name: "Bash",
    tool_input: { command },
    tool_response: { stderr: output, exit_code: 1 },
  };
}

function successPayload(command: string, sessionId = "session-a") {
  return {
    session_id: sessionId,
    cwd: "/repo/project",
    tool_name: "Bash",
    tool_input: { command },
    tool_response: { stdout: "ok", exit_code: 0 },
  };
}

afterEach(() => {
  while (temporaryDirectories.length) {
    rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
  }
});

describe("hook episode controller", () => {
  it("triggers only for a reusable technical fingerprint", async () => {
    const dbPath = databasePath();
    let searches = 0;
    const search = async () => {
      searches += 1;
      return [{ id: "S-1", title: "Stripe webhook fix" }];
    };

    const skipped = await runHookEvent({
      adapter: "codex",
      event: "UserPromptSubmit",
      payload: promptPayload("What is a daemon?"),
      dbPath,
      search,
    });
    const triggered = await runHookEvent({
      adapter: "codex",
      event: "UserPromptSubmit",
      payload: promptPayload("Does Stripe require a raw webhook body?"),
      dbPath,
      search,
    });

    expect(skipped.searched).toBe(false);
    expect(triggered.searched).toBe(true);
    expect(searches).toBe(1);
  });

  it("performs one lookup per unchanged episode and reopens on context or fingerprint change", async () => {
    const dbPath = databasePath();
    let searches = 0;
    const search = async () => {
      searches += 1;
      return [{ id: `S-${searches}`, title: "Prior fix" }];
    };
    const first = "Does Stripe require a raw webhook body?";

    const firstResult = await runHookEvent({
      adapter: "codex",
      event: "UserPromptSubmit",
      payload: promptPayload(first),
      dbPath,
      search,
    });
    const unchanged = await runHookEvent({
      adapter: "codex",
      event: "UserPromptSubmit",
      payload: promptPayload(first),
      dbPath,
      search,
    });
    const changedContext = await runHookEvent({
      adapter: "codex",
      event: "UserPromptSubmit",
      payload: promptPayload("Does Stripe require a raw webhook body for retries?"),
      dbPath,
      search,
    });
    const changedFingerprint = await runHookEvent({
      adapter: "codex",
      event: "UserPromptSubmit",
      payload: promptPayload("Does Prisma retry Neon cold-start failures?"),
      dbPath,
      search,
    });

    expect(firstResult.searched).toBe(true);
    expect(unchanged.searched).toBe(false);
    expect(changedContext.searched).toBe(true);
    expect(changedFingerprint.searched).toBe(true);
    expect(searches).toBe(3);
  });

  it("fails open after the one-second search timeout", async () => {
    const dbPath = databasePath();
    const result = await runHookEvent({
      adapter: "codex",
      event: "UserPromptSubmit",
      payload: promptPayload("Does Stripe require a raw webhook body?"),
      dbPath,
      search: (_query, { signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve([]), { once: true });
        }),
    });

    expect(result.searchStatus).toBe("team_search_unavailable");
    expect(result.output).toContain("team_search_unavailable");
  }, 3_000);

  it("keeps concurrent sessions separate", async () => {
    const dbPath = databasePath();
    let searches = 0;
    const search = async () => {
      searches += 1;
      return [{ id: "S-1", title: "Prior fix" }];
    };
    const [first, second] = await Promise.all([
      runHookEvent({
        adapter: "codex",
        event: "UserPromptSubmit",
        payload: promptPayload("Does Stripe require a raw webhook body?", "session-a"),
        dbPath,
        search,
      }),
      runHookEvent({
        adapter: "codex",
        event: "UserPromptSubmit",
        payload: promptPayload("Does Stripe require a raw webhook body?", "session-b"),
        dbPath,
        search,
      }),
    ]);

    expect(first.episodeId).not.toBe(second.episodeId);
    expect(searches).toBe(2);
  });

  it("does not treat an unrelated clean command as verification", async () => {
    const dbPath = databasePath();
    await runHookEvent({
      adapter: "codex",
      event: "PostToolUse",
      payload: failurePayload("pnpm run build -- auth"),
      dbPath,
    });
    await runHookEvent({
      adapter: "codex",
      event: "PostToolUse",
      payload: {
        session_id: "session-a",
        cwd: "/repo/project",
        tool_name: "Write",
        tool_input: { file_path: "src/auth.ts", content: "fixed" },
        tool_response: { success: true },
      },
      dbPath,
    });
    const unrelated = await runHookEvent({
      adapter: "codex",
      event: "PostToolUse",
      payload: successPayload("npm run lint"),
      dbPath,
    });

    expect(unrelated.verificationLevel).toBe("low");
  });

  it("classifies exact reruns as high and linked alternate checks as medium", async () => {
    const exactDb = databasePath();
    await runHookEvent({
      adapter: "codex",
      event: "PostToolUse",
      payload: failurePayload("pnpm run build -- auth"),
      dbPath: exactDb,
    });
    await runHookEvent({
      adapter: "codex",
      event: "PostToolUse",
      payload: {
        session_id: "session-a",
        cwd: "/repo/project",
        tool_name: "Write",
        tool_input: { file_path: "src/auth.ts", content: "fixed" },
        tool_response: { success: true },
      },
      dbPath: exactDb,
    });
    const exact = await runHookEvent({
      adapter: "codex",
      event: "PostToolUse",
      payload: successPayload("pnpm run build -- auth"),
      dbPath: exactDb,
    });

    const alternateDb = databasePath();
    await runHookEvent({
      adapter: "codex",
      event: "PostToolUse",
      payload: failurePayload("pnpm run build -- auth"),
      dbPath: alternateDb,
    });
    await runHookEvent({
      adapter: "codex",
      event: "PostToolUse",
      payload: {
        session_id: "session-a",
        cwd: "/repo/project",
        tool_name: "Write",
        tool_input: { file_path: "src/auth.ts", content: "fixed" },
        tool_response: { success: true },
      },
      dbPath: alternateDb,
    });
    const alternate = await runHookEvent({
      adapter: "codex",
      event: "PostToolUse",
      payload: successPayload("pnpm test -- auth"),
      dbPath: alternateDb,
    });

    expect(exact.verificationLevel).toBe("high");
    expect(alternate.verificationLevel).toBe("medium");
  });

  it("interrupts one eligible Stop, then permits completion and records a miss", async () => {
    const dbPath = databasePath();
    await runHookEvent({
      adapter: "codex",
      event: "PostToolUse",
      payload: failurePayload("pnpm run build -- auth"),
      dbPath,
    });
    await runHookEvent({
      adapter: "codex",
      event: "PostToolUse",
      payload: {
        session_id: "session-a",
        cwd: "/repo/project",
        tool_name: "Write",
        tool_input: { file_path: "src/auth.ts", content: "fixed" },
        tool_response: { success: true },
      },
      dbPath,
    });
    await runHookEvent({
      adapter: "codex",
      event: "PostToolUse",
      payload: successPayload("pnpm run build -- auth"),
      dbPath,
    });
    const first = await runHookEvent({
      adapter: "codex",
      event: "Stop",
      payload: { session_id: "session-a", cwd: "/repo/project" },
      dbPath,
    });
    const second = await runHookEvent({
      adapter: "codex",
      event: "Stop",
      payload: { session_id: "session-a", cwd: "/repo/project", stop_hook_active: true },
      dbPath,
    });

    expect(first.interrupted).toBe(true);
    expect(JSON.parse(first.output)).toMatchObject({ decision: "block" });
    expect(second.interrupted).toBeUndefined();
    expect(second.missedCapture).toBe(true);
    expect(JSON.parse(second.output)).toEqual({ continue: true });
  });

  it("surfaces ledger evidence IDs in the checkpoint capture instruction", async () => {
    const dbPath = databasePath();
    await runHookEvent({
      adapter: "codex",
      event: "PostToolUse",
      payload: failurePayload("pnpm run build -- auth"),
      dbPath,
    });
    await runHookEvent({
      adapter: "codex",
      event: "PostToolUse",
      payload: {
        session_id: "session-a",
        cwd: "/repo/project",
        tool_name: "Write",
        tool_input: { file_path: "src/auth.ts", content: "fixed" },
        tool_response: { success: true },
      },
      dbPath,
    });
    await runHookEvent({
      adapter: "codex",
      event: "PostToolUse",
      payload: successPayload("pnpm run build -- auth"),
      dbPath,
    });
    const result = await runHookEvent({
      adapter: "codex",
      event: "Stop",
      payload: { session_id: "session-a", cwd: "/repo/project" },
      dbPath,
      evidenceRefsForSession: (sessionId) =>
        sessionId === "session-a" ? ["evt_abc12345", "evt_def67890"] : [],
    });

    expect(result.interrupted).toBe(true);
    const reason = JSON.parse(result.output).reason as string;
    expect(reason).toContain("remember_memory");
    expect(reason).toContain("evt_abc12345");
    expect(reason).toContain("evidence_refs");
  });

  it("renders current Codex, Claude, Cursor, and Pi output forms", async () => {
    const search = async () => [{ id: "S-1", title: "Prior fix" }];
    const codex = await runHookEvent({
      adapter: "codex",
      event: "UserPromptSubmit",
      payload: promptPayload("Does Stripe require a raw webhook body?", "codex"),
      dbPath: databasePath(),
      search,
    });
    const codexPreTool = await runHookEvent({
      adapter: "codex",
      event: "PreToolUse",
      payload: {
        session_id: "codex",
        cwd: "/repo/project",
        tool_name: "Bash",
        tool_input: { command: "pnpm test" },
      },
      dbPath: databasePath(),
      search,
    });
    const claude = await runHookEvent({
      adapter: "claude",
      event: "PostToolUse",
      payload: failurePayload("pnpm run build -- auth", "claude"),
      dbPath: databasePath(),
      search,
    });
    const cursor = await runHookEvent({
      adapter: "cursor",
      event: "UserPromptSubmit",
      payload: promptPayload("Does Stripe require a raw webhook body?", "cursor"),
      dbPath: databasePath(),
      search,
    });
    const pi = await runHookEvent({
      adapter: "pi",
      event: "UserPromptSubmit",
      payload: promptPayload("Does Stripe require a raw webhook body?", "pi"),
      dbPath: databasePath(),
      search,
    });

    expect(JSON.parse(codex.output).hookSpecificOutput).toMatchObject({
      hookEventName: "UserPromptSubmit",
    });
    expect(JSON.parse(codexPreTool.output)).toEqual({});
    expect(JSON.parse(claude.output).hookSpecificOutput).toMatchObject({
      hookEventName: "PostToolUse",
    });
    expect(JSON.parse(cursor.output)).toMatchObject({
      continue: true,
      user_message: expect.any(String),
    });
    expect(pi.output).toContain("ClankerOverflow prior-fix lookup");
  });
});
