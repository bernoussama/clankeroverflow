import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";

import { resolveConfig } from "./config";
import { openLocalDb } from "./local-db";
import { pendingSolutionsMigrationCount } from "./solutions-migration";
import { LocalBackend } from "./local-backend";

/**
 * `clanker doctor` (plan §3.7/Phase 3): one deterministic diagnostic that
 * reports versions, backend and workspace binding, repository registration,
 * hook/plugin installation state, evidence capabilities, the last feed
 * position, and outbox/migration state.
 */

export type KnowledgeDoctorCheck = {
  name: string;
  ok: boolean;
  detail: string;
};

export type KnowledgeDoctorReport = {
  version: string;
  mode: string;
  configPath: string;
  localDbPath: string;
  serverUrl: string;
  workspaceId: string;
  installationId: string;
  repositoryId: string;
  checks: KnowledgeDoctorCheck[];
};

function codexConfigPath() {
  return join(process.env.CODEX_HOME ?? join(os.homedir(), ".codex"), "config.toml");
}

function codexInstalled(configuredCommand: string) {
  const path = codexConfigPath();
  if (!existsSync(path)) return { installed: false, detail: `no config at ${path}` };
  const text = readFileSync(path, "utf8");
  const hasServer = text.includes(configuredCommand) || text.includes("clankeroverflow");
  return {
    installed: hasServer,
    detail: hasServer ? `configured in ${path}` : `no clankeroverflow MCP entry in ${path}`,
  };
}

function opencodeInstalled(configDir: string) {
  const candidates = [
    join(os.homedir(), ".config", "opencode", "opencode.json"),
    join(os.homedir(), ".config", "opencode", "config.json"),
  ];
  for (const path of candidates) {
    if (existsSync(path) && readFileSync(path, "utf8").includes("clankeroverflow")) {
      return { installed: true, detail: `configured in ${path}` };
    }
  }
  return {
    installed: false,
    detail: `no clankeroverflow MCP entry (config dir ${configDir})`,
  };
}

export async function gatherKnowledgeDoctor(
  options: { localDbPath?: string } = {},
): Promise<KnowledgeDoctorReport> {
  const packageJson = (await import("../../package.json")).default as { version: string };
  const config = resolveConfig({
    ...(options.localDbPath ? { CLANKER_LOCAL_DB: options.localDbPath } : {}),
  });

  const checks: KnowledgeDoctorCheck[] = [];
  checks.push({
    name: "cli version",
    ok: true,
    detail: packageJson.version,
  });
  checks.push({
    name: "mode",
    ok: true,
    detail: config.mode,
  });
  checks.push({
    name: "workspace",
    ok: Boolean(config.workspaceId),
    detail: config.workspaceId || "not configured (local-only knowledge)",
  });
  checks.push({
    name: "installation",
    ok: Boolean(config.installationId || config.apiKey),
    detail: config.installationId || (config.apiKey ? "credential present" : "no credential"),
  });
  checks.push({
    name: "repository scope",
    ok: true,
    detail: config.repositoryId || "unscoped (workspace-wide retrieval)",
  });

  // Evidence capabilities: the local ledger table must exist.
  let evidenceOk = false;
  let knowledgeRows = 0;
  let lastSeq = 0;
  let pendingOps = 0;
  let failedOps = 0;
  try {
    const db = openLocalDb(config.localDbPath);
    try {
      const ledgerTable = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'evidence_ledger'",
        )
        .get();
      evidenceOk = Boolean(ledgerTable);
      knowledgeRows = (
        db.prepare("SELECT COUNT(*) AS n FROM knowledge").get() as { n: number }
      ).n;
      lastSeq = (
        db
          .prepare(
            "SELECT COALESCE(last_seq, 0) AS s FROM knowledge_sync_state WHERE workspace_id = ?",
          )
          .get(config.workspaceId || "local") as { s: number } | undefined
      )?.s ?? 0;
      const queue = db
        .prepare(
          "SELECT status, COUNT(*) AS n FROM knowledge_pending_queue GROUP BY status",
        )
        .all() as Array<{ status: string; n: number }>;
      pendingOps = queue.filter((row) => row.status === "pending" || row.status === "in_flight").reduce((t, r) => t + r.n, 0);
      failedOps = queue.filter((row) => row.status === "failed").reduce((t, r) => t + r.n, 0);
    } finally {
      db.close();
    }
    checks.push({
      name: "evidence ledger",
      ok: evidenceOk,
      detail: evidenceOk ? "available" : "missing (older local database)",
    });
    checks.push({
      name: "local knowledge",
      ok: true,
      detail: `${knowledgeRows} entries, feed position ${lastSeq}`,
    });
    checks.push({
      name: "outbox",
      ok: failedOps === 0,
      detail: failedOps
        ? `${pendingOps} pending, ${failedOps} failed`
        : `${pendingOps} pending, no failures`,
    });
  } catch (error) {
    checks.push({
      name: "local knowledge store",
      ok: false,
      detail: safeDetail(error),
    });
  }

  try {
    const pendingMigration = pendingSolutionsMigrationCount(config.localDbPath, {
      workspaceId: config.workspaceId || "local",
    });
    checks.push({
      name: "fix migration",
      ok: pendingMigration === 0,
      detail:
        pendingMigration === 0
          ? "solutions migrated"
          : `${pendingMigration} solutions pending (run clanker migrate-solutions)`,
    });
  } catch (error) {
    checks.push({ name: "fix migration", ok: false, detail: safeDetail(error) });
  }

  try {
    const local = new LocalBackend(config.localDbPath);
    const status = await local.status();
    local.close();
    checks.push({
      name: "local store integrity",
      ok: status.integrity && status.fts5,
      detail: `integrity ${status.integrity ? "ok" : "failed"}, FTS5 ${status.fts5 ? "available" : "unavailable"}`,
    });
  } catch (error) {
    checks.push({ name: "local store integrity", ok: false, detail: safeDetail(error) });
  }

  // Integration state.
  const codex = codexInstalled("clankeroverflow");
  checks.push({ name: "codex integration", ok: codex.installed, detail: codex.detail });
  const opencode = opencodeInstalled(config.configPath ?? "");
  checks.push({ name: "opencode integration", ok: opencode.installed, detail: opencode.detail });

  return {
    version: packageJson.version,
    mode: config.mode,
    configPath: config.configPath ?? "",
    localDbPath: config.localDbPath,
    serverUrl: config.serverUrl,
    workspaceId: config.workspaceId,
    installationId: config.installationId,
    repositoryId: config.repositoryId,
    checks,
  };
}

function safeDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function formatKnowledgeDoctor(report: KnowledgeDoctorReport): string {
  const lines = [
    "ClankerOverflow doctor",
    `CLI ${report.version} | mode ${report.mode} | config ${report.configPath}`,
    `workspace ${report.workspaceId || "-"} | repository ${report.repositoryId || "-"}`,
    "",
    ...report.checks.map((check) => {
      const mark = check.ok ? "✔" : "!";
      return `${mark} ${check.name}: ${check.detail}`;
    }),
  ];
  return lines.join("\n");
}
