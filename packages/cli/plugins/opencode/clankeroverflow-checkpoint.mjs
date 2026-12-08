// ClankerOverflow OpenCode plugin (plan §3.9, Phase 3).
//
// Installed by `clanker setup --agent opencode` into the OpenCode plugin
// directory. It feeds the same evidence ledger the Codex hooks use and, at
// session completion, delivers the same one-time checkpoint capture
// instruction by calling the `clanker hook` sidecar.

const SIDECAR_ARGS = ["hook", "--agent", "opencode", "--event"];

async function runSidecar(event, payload) {
  try {
    const { execFile } = await import("node:child_process");
    const result = await new Promise((resolve, reject) => {
      execFile(
        "clanker",
        [...SIDECAR_ARGS, event],
        { input: JSON.stringify(payload), timeout: 10_000 },
        (error, stdout) => {
          if (error) reject(error);
          else resolve(stdout);
        },
      );
    });
    return JSON.parse(result);
  } catch {
    // Hooks are advisory: never fail the session on sidecar errors.
    return {};
  }
}

export const ClankerOverflowCheckpoint = async ({ client }) => {
  let checkpointed = new Set();

  return {
    async event({ event }) {
      // Session completion: deliver the checkpoint capture instruction once.
      if (event.type === "session.idle") {
        const sessionId = event.properties?.info?.id ?? event.properties?.sessionID;
        if (!sessionId || checkpointed.has(sessionId)) return;
        checkpointed.add(sessionId);
        const checkpoint = await runSidecar("Stop", {
          session_id: sessionId,
          cwd: process.cwd?.() ?? undefined,
        });
        const reason = checkpoint?.reason;
        if (!reason) return;
        try {
          await client.session.prompt({
            pathParams: { id: sessionId },
            body: { parts: [{ type: "text", text: reason }] },
          });
        } catch {
          // The session may already be closed; the reminder is best-effort.
        }
        return;
      }

      // Tool completion: feed the evidence ledger through the same sidecar
      // the Codex hooks use, so OpenCode sessions cite evidence IDs at the
      // checkpoint.
      if (event.type === "tool.execute.after" || event.type === "session.error") {
        const info = event.properties ?? {};
        await runSidecar(event.type === "tool.execute.after" ? "PostToolUse" : event.type, {
          session_id: info.sessionID ?? info.sessionId,
          cwd: process.cwd?.() ?? undefined,
          tool_name: info.tool,
          tool_input: info.input ?? info.args,
          tool_response: info.output,
        });
      }
    },
  };
};
