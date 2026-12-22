import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import Database from "better-sqlite3";

import { FROZEN } from "./config";
import type { Conversation, Question } from "./dataset";
import { type ContextSession, cutWindow, windowFor } from "./prompt";

const run = promisify(execFile);

/** `searchSessions` from the frozen commit; only what this arm passes and reads is typed. */
type SearchSessions = (
  db: Database.Database,
  params: { query: string; repo: null; allRepos: true; limit: number },
) => Array<{ sessionId: string }>;

export type FrozenClanker = { cli: string; searchSessions: SearchSessions };

/**
 * ClankerOverflow as shipped at the frozen commit: sessions are written as Claude
 * Code transcripts, captured by its real CLI and searched by its own search code.
 * Search is called in-process because starting the CLI 1,986 times is nearly all
 * Node start-up. Everything lives in a throwaway home, so the user's transcripts,
 * config and databases are never read or written.
 */
export class ClankerStore {
  private readonly repo: string;
  private readonly dbPath: string;
  private readonly env: NodeJS.ProcessEnv;
  private db?: Database.Database;

  constructor(
    private readonly clanker: FrozenClanker,
    private readonly dir: string,
  ) {
    this.repo = join(dir, "repo");
    this.dbPath = join(dir, "sessions.db");
    this.env = sandboxEnv(dir);
  }

  async ingest(conversation: Conversation): Promise<void> {
    rmSync(this.dir, { recursive: true, force: true });
    const project = join(this.dir, "claude", "projects", conversation.id);
    const config = join(this.dir, "xdg-config", "clankeroverflow");
    for (const path of [this.repo, project, config]) mkdirSync(path, { recursive: true });
    execFileSync("git", ["init", "-q", "."], { cwd: this.repo, env: this.env });
    writeFileSync(join(config, "config.json"), JSON.stringify(sandboxConfig(this.dir)));

    for (const session of conversation.sessions) {
      const lines = session.messages.map((m, i) =>
        JSON.stringify({
          type: m.role,
          uuid: `${session.id}:m${i}`,
          sessionId: session.id,
          cwd: this.repo,
          timestamp: session.date,
          message: { content: [{ type: "text", text: m.text }] },
        }),
      );
      writeFileSync(join(project, `${session.id}.jsonl`), `${lines.join("\n")}\n`);
    }
    await run(process.execPath, [this.clanker.cli, "capture", "--db", this.dbPath], {
      cwd: this.repo,
      env: this.env,
      timeout: 120_000,
    });

    this.db = new Database(this.dbPath, { readonly: true });
    const stored = this.db.prepare("SELECT COUNT(*) FROM message").pluck().get();
    const expected = conversation.sessions.reduce((sum, s) => sum + s.messages.length, 0);
    if (stored !== expected) {
      throw new Error(`${conversation.id}: captured ${stored} of ${expected} messages`);
    }
  }

  retrieve(question: Question): ContextSession[] {
    if (!this.db) throw new Error("ingest a conversation first");
    const hits = this.clanker.searchSessions(this.db, {
      query: question.text,
      // The sandbox holds one repository, so this is the CLI's default scope.
      repo: null,
      allRepos: true,
      limit: FROZEN.searchLimit,
    });
    const ranked = this.rankMessages(question.text);
    return hits.flatMap(({ sessionId }, rank) => {
      const window = windowFor(rank, hits.length);
      return window ? this.readWindow(sessionId, ranked.get(sessionId) ?? [], window) : [];
    });
  }

  close(): void {
    this.db?.close();
  }

  private readWindow(
    id: string,
    rankedSeqs: number[],
    options: NonNullable<ReturnType<typeof windowFor>>,
  ): ContextSession {
    if (!this.db) throw new Error("ingest a conversation first");
    const date = this.db.prepare("SELECT started_at FROM session WHERE id = ?").pluck().get(id);
    if (typeof date !== "string") throw new Error(`session ${id} is not in the database`);
    const rows = this.db
      .prepare(
        "SELECT ingest_seq AS seq, role, text FROM message WHERE session_id = ? ORDER BY ingest_seq",
      )
      .all(id) as Array<{ seq: number; role: string; text: string }>;
    const position = new Map(rows.map((row, i) => [row.seq, i]));
    const ranked = rankedSeqs.flatMap((seq) => position.get(seq) ?? []);
    return { id, date, messages: cutWindow(rows, ranked, date, options) };
  }

  /**
   * Matching messages of every session, best first, by the frozen code's own rule
   * (`sessions read --query`: most query terms, then bm25). Repeated here because
   * that code is private and shows up to 15 messages, not the fair run's 12.
   */
  private rankMessages(query: string): Map<string, number[]> {
    const bySession = new Map<string, number[]>();
    const terms = queryTerms(query);
    if (!terms.length || !this.db) return bySession;
    const sets = terms.map(
      (_, i) =>
        `t${i} AS MATERIALIZED (SELECT rowid AS r FROM message_fts WHERE message_fts MATCH @t${i})`,
    );
    const coverage = terms.map((_, i) => `(m.rowid IN (SELECT r FROM t${i}))`).join(" + ");
    const rows = this.db
      .prepare(
        `WITH ${sets.join(", ")}
         SELECT m.session_id AS id, m.ingest_seq AS seq
         FROM message_fts JOIN message m ON m.rowid = message_fts.rowid
         WHERE message_fts MATCH @match
         ORDER BY (${coverage}) DESC, bm25(message_fts), m.ingest_seq`,
      )
      .all({
        ...Object.fromEntries(terms.map((term, i) => [`t${i}`, `${quoteTerm(term)} *`])),
        match: terms.map(quoteTerm).join(" OR "),
      }) as Array<{ id: string; seq: number }>;
    for (const { id, seq } of rows) {
      const seqs = bySession.get(id);
      if (seqs) seqs.push(seq);
      else bySession.set(id, [seq]);
    }
    return bySession;
  }
}

const STOP_WORDS = new Set(
  `a an and are as at be but by can did do does for from had has have how i if in into is it its
   me my not of on or our so than that the their then there these they this to up was we were
   what when where which who why will with would you your`.split(/\s+/),
);

const quoteTerm = (term: string) => `"${term.replaceAll('"', '""')}"`;

/** Same term rule as the frozen CLI's search. */
function queryTerms(query: string): string[] {
  const unique = new Map<string, string>();
  for (const term of query.split(/\s+/).filter(Boolean)) {
    if (!unique.has(term.toLowerCase())) unique.set(term.toLowerCase(), term);
  }
  const kept = [...unique].filter(([key]) => !STOP_WORDS.has(key));
  return (kept.length ? kept : [...unique]).map(([, term]) => term);
}

/** A minimal environment: no API keys and no path that leads to the user's real data. */
function sandboxEnv(dir: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: join(dir, "home"),
    CLAUDE_CONFIG_DIR: join(dir, "claude"),
    CODEX_HOME: join(dir, "codex"),
    XDG_CONFIG_HOME: join(dir, "xdg-config"),
    XDG_DATA_HOME: join(dir, "xdg-data"),
    XDG_CACHE_HOME: join(dir, "xdg-cache"),
    CLANKER_LOCAL_DB: join(dir, "xdg-data", "clankeroverflow", "solutions.sqlite"),
    CLANKER_HOOKS_DISABLED: "1",
  };
}

function sandboxConfig(dir: string) {
  return {
    version: 3,
    mode: "local",
    local: { databasePath: join(dir, "xdg-data", "clankeroverflow", "solutions.sqlite") },
    remote: {
      serverUrl: "https://api.clankeroverflow.com",
      webUrl: "https://clankeroverflow.com",
      workspaceUrl: "https://clankeroverflow.com",
      workspaceId: "",
      installationId: "",
    },
    repositoryId: "",
    sessions: { capture: true, ignoreCwds: [] },
  };
}

/** Clone the frozen commit next to the data and build its CLI. Safe to call again. */
export async function buildFrozenClanker(
  repoRoot: string,
  dataDir: string,
): Promise<FrozenClanker> {
  const commit = FROZEN.clankerCommit;
  const dir = join(dataDir, `cli-${commit.slice(0, 7)}`);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  if (!existsSync(join(dir, ".git"))) {
    mkdirSync(dataDir, { recursive: true });
    execFileSync("git", ["clone", "-q", "--no-checkout", repoRoot, dir], { stdio: "inherit" });
  }
  if (git("rev-parse", "HEAD").trim() !== commit) {
    try {
      git("checkout", "-q", "--detach", commit);
    } catch {
      throw new Error(`commit ${commit} is missing; run \`git fetch origin feat/code-anchors\``);
    }
  }
  if (git("status", "--porcelain").trim()) throw new Error(`${dir} has local changes`);
  const entry = join(dir, "packages", "cli", "dist", "index.mjs");
  if (!existsSync(entry)) {
    const pnpm = (...args: string[]) => execFileSync("pnpm", args, { cwd: dir, stdio: "inherit" });
    pnpm("install", "--frozen-lockfile", "--filter", "@clankeroverflow/cli...");
    pnpm("--filter", "@clankeroverflow/cli", "run", "build");
  }
  const source = join(dir, "packages", "cli", "src", "sessions", "search.ts");
  const { searchSessions } = (await import(pathToFileURL(source).href)) as {
    searchSessions: SearchSessions;
  };
  return { cli: entry, searchSessions };
}
