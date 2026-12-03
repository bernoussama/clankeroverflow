import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from "vitest";
import { createProgram } from "./index";
import { LocalBackend } from "./mcp/local-backend";
import pc from "picocolors";

async function withLocalCliEnv<T>(run: (dbPath: string) => Promise<T>) {
  const previousMode = process.env.CLANKER_MODE;
  const previousDb = process.env.CLANKER_LOCAL_DB;
  const dir = mkdtempSync(join(tmpdir(), "clanker-cli-local-"));

  try {
    process.env.CLANKER_MODE = "local";
    process.env.CLANKER_LOCAL_DB = join(dir, "solutions.sqlite");
    return await run(process.env.CLANKER_LOCAL_DB);
  } finally {
    if (previousMode === undefined) {
      delete process.env.CLANKER_MODE;
    } else {
      process.env.CLANKER_MODE = previousMode;
    }
    if (previousDb === undefined) {
      delete process.env.CLANKER_LOCAL_DB;
    } else {
      process.env.CLANKER_LOCAL_DB = previousDb;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("CLI", () => {
  let consoleLogMock: MockInstance<typeof console.log>;
  let consoleErrorMock: MockInstance<typeof console.error>;
  let processExitMock: MockInstance<typeof process.exit>;
  let fetchMock: MockInstance<typeof global.fetch>;
  let previousMode: string | undefined;
  let previousDb: string | undefined;
  let previousSemantic: string | undefined;
  let previousApiKey: string | undefined;
  let previousXdgConfigHome: string | undefined;
  let previousXdgCacheHome: string | undefined;
  let previousHome: string | undefined;
  let previousModelPath: string | undefined;
  let previousModelDimensions: string | undefined;
  let testHome: string;

  beforeEach(() => {
    previousMode = process.env.CLANKER_MODE;
    previousDb = process.env.CLANKER_LOCAL_DB;
    previousSemantic = process.env.CLANKER_LOCAL_SEMANTIC;
    previousApiKey = process.env.CLANKER_API_KEY;
    previousXdgConfigHome = process.env.XDG_CONFIG_HOME;
    previousXdgCacheHome = process.env.XDG_CACHE_HOME;
    previousHome = process.env.HOME;
    previousModelPath = process.env.CLANKER_LOCAL_MODEL_PATH;
    previousModelDimensions = process.env.CLANKER_LOCAL_MODEL_DIMENSIONS;
    testHome = mkdtempSync(join(tmpdir(), "clanker-cli-test-home-"));
    delete process.env.CLANKER_MODE;
    delete process.env.CLANKER_LOCAL_DB;
    delete process.env.CLANKER_LOCAL_SEMANTIC;
    delete process.env.CLANKER_API_KEY;
    delete process.env.CLANKER_LOCAL_MODEL_PATH;
    delete process.env.CLANKER_LOCAL_MODEL_DIMENSIONS;
    process.env.XDG_CONFIG_HOME = join(testHome, ".config");
    process.env.XDG_CACHE_HOME = join(testHome, ".cache");
    process.env.HOME = testHome;

    consoleLogMock = vi.spyOn(console, "log").mockImplementation(() => {});
    consoleErrorMock = vi.spyOn(console, "error").mockImplementation(() => {});
    processExitMock = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`Process.exit(${code})`);
    }) as any);
    fetchMock = vi.spyOn(global, "fetch").mockImplementation(async () => {
      return new Response(JSON.stringify({ result: { data: {} } }), {
        headers: { "Content-Type": "application/json" },
      });
    });
  });

  afterEach(() => {
    consoleLogMock.mockRestore();
    consoleErrorMock.mockRestore();
    processExitMock.mockRestore();
    fetchMock.mockRestore();
    if (previousMode === undefined) delete process.env.CLANKER_MODE;
    else process.env.CLANKER_MODE = previousMode;
    if (previousDb === undefined) delete process.env.CLANKER_LOCAL_DB;
    else process.env.CLANKER_LOCAL_DB = previousDb;
    if (previousSemantic === undefined) delete process.env.CLANKER_LOCAL_SEMANTIC;
    else process.env.CLANKER_LOCAL_SEMANTIC = previousSemantic;
    if (previousApiKey === undefined) delete process.env.CLANKER_API_KEY;
    else process.env.CLANKER_API_KEY = previousApiKey;
    if (previousXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousXdgConfigHome;
    if (previousXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previousXdgCacheHome;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousModelPath === undefined) delete process.env.CLANKER_LOCAL_MODEL_PATH;
    else process.env.CLANKER_LOCAL_MODEL_PATH = previousModelPath;
    if (previousModelDimensions === undefined) delete process.env.CLANKER_LOCAL_MODEL_DIMENSIONS;
    else process.env.CLANKER_LOCAL_MODEL_DIMENSIONS = previousModelDimensions;
    rmSync(testHome, { recursive: true, force: true });
  });

  describe("log command", () => {
    test("fails if --problem is missing", async () => {
      const program = createProgram();
      try {
        await program.parseAsync(["node", "test", "log", "--solution", "test solution"]);
      } catch (e: any) {
        expect(e.message).toBe("Process.exit(1)");
      }
      expect(consoleErrorMock).toHaveBeenCalledWith(
        pc.red(pc.bold("✖ Error: ")) + pc.red("--problem is required."),
      );
    });

    test("fails if both --solution and --file are missing", async () => {
      const program = createProgram();
      try {
        await program.parseAsync(["node", "test", "log", "--problem", "test problem"]);
      } catch (e: any) {
        expect(e.message).toBe("Process.exit(1)");
      }
      expect(consoleErrorMock).toHaveBeenCalledWith(
        pc.red(pc.bold("✖ Error: ")) + pc.red("Either --solution or --file is required."),
      );
    });

    test("stores a compatibility solution locally even when remote mode is configured", async () => {
      const program = createProgram();
      await program.parseAsync([
        "node",
        "test",
        "log",
        "--problem",
        "test problem",
        "--solution",
        "test solution",
        "--tags",
        "react",
      ]);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(consoleLogMock).toHaveBeenCalledWith(
        expect.stringContaining("Compatibility solution stored locally as legacy_unverified:"),
      );
    });

    test("logs locally without calling the hosted API", async () => {
      await withLocalCliEnv(async () => {
        const program = createProgram();
        await program.parseAsync([
          "node",
          "test",
          "log",
          "--problem",
          "Local SQLite WAL busy error",
          "--solution",
          "Close stale readers before retrying the write transaction",
          "--tags",
          "sqlite,local",
        ]);

        expect(fetchMock).not.toHaveBeenCalled();
        expect(consoleLogMock).toHaveBeenCalledWith(
          expect.stringContaining("Compatibility solution stored locally as legacy_unverified:"),
        );
      });
    });

    test("fails closed without a hosted request when persisted config is invalid", async () => {
      const previousXdg = process.env.XDG_CONFIG_HOME;
      const dir = mkdtempSync(join(tmpdir(), "clanker-invalid-config-"));
      process.env.XDG_CONFIG_HOME = dir;
      mkdirSync(join(dir, "clankeroverflow"), { recursive: true });
      writeFileSync(join(dir, "clankeroverflow", "config.json"), "{ broken");

      try {
        const program = createProgram();
        await expect(
          program.parseAsync([
            "node",
            "test",
            "log",
            "--problem",
            "private",
            "--solution",
            "private",
          ]),
        ).rejects.toThrow("Process.exit(1)");
        expect(fetchMock).not.toHaveBeenCalled();
        expect(consoleErrorMock).toHaveBeenCalledWith(
          expect.stringContaining("Invalid ClankerOverflow config"),
        );
      } finally {
        if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = previousXdg;
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("learn command", () => {
    test("learns locally and writes a repo Markdown mirror", async () => {
      await withLocalCliEnv(async (dbPath) => {
        const repo = mkdtempSync(join(tmpdir(), "clanker-cli-learn-repo-"));
        mkdirSync(join(repo, ".git"), { recursive: true });

        try {
          const program = createProgram();
          await program.parseAsync([
            "node",
            "test",
            "learn",
            "--problem",
            "Expo Router reload keeps stale native bundle after SDK upgrade",
            "--root-cause",
            "Metro kept the old native module graph after the SDK changed.",
            "--solution",
            "Clear Metro and Expo caches, then rebuild the native runtime.",
            "--verification",
            "pnpm expo start --clear loaded the new native module graph.",
            "--tags",
            "expo,metro",
            "--fingerprints",
            "expo metro stale native bundle",
            "--repo",
            repo,
          ]);

          expect(fetchMock).not.toHaveBeenCalled();
          expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining("Learned"));
          expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining("Markdown note:"));

          const noteDir = join(repo, ".clankeroverflow", "solutions");
          const notes = readdirSync(noteDir).filter((entry) => entry.endsWith(".md"));
          expect(notes).toHaveLength(1);
          const note = readFileSync(join(noteDir, notes[0]!), "utf8");
          expect(note).toContain("# Problem");
          expect(note).toContain("Expo Router reload keeps stale native bundle");
          expect(note).toContain("## Verification");

          const backend = new LocalBackend(dbPath);
          const results = await backend.search({
            query: "expo metro stale native bundle",
            limit: 1,
            mode: "keyword",
          });
          expect(results[0]?.problem).toContain("Expo Router reload");
          expect(results[0]?.solution).toContain("## Root Cause");
        } finally {
          rmSync(repo, { recursive: true, force: true });
        }
      });
    });

    test("rejects unverified learn entries", async () => {
      await withLocalCliEnv(async () => {
        const program = createProgram();
        await expect(
          program.parseAsync([
            "node",
            "test",
            "learn",
            "--problem",
            "Unverified problem",
            "--root-cause",
            "Unknown root cause",
            "--solution",
            "Maybe clear cache",
            "--tags",
            "cache",
            "--no-markdown",
          ]),
        ).rejects.toThrow("Process.exit(1)");

        expect(fetchMock).not.toHaveBeenCalled();
        expect(consoleErrorMock).toHaveBeenCalledWith(
          expect.stringContaining("Error learning solution"),
        );
        expect(consoleErrorMock).toHaveBeenCalledWith(
          expect.stringContaining("verification is required"),
        );
      });
    });

    test("sync imports repo notes and export regenerates notes from the local DB", async () => {
      await withLocalCliEnv(async (dbPath) => {
        const repo = mkdtempSync(join(tmpdir(), "clanker-cli-learn-sync-repo-"));
        const exportRepo = mkdtempSync(join(tmpdir(), "clanker-cli-learn-export-repo-"));
        mkdirSync(join(repo, ".git"), { recursive: true });
        mkdirSync(join(exportRepo, ".git"), { recursive: true });

        try {
          const learnProgram = createProgram();
          await learnProgram.parseAsync([
            "node",
            "test",
            "learn",
            "--problem",
            "Expo Router reload keeps stale native bundle after SDK upgrade",
            "--root-cause",
            "Metro kept the old native module graph after the SDK changed.",
            "--solution",
            "Clear Metro and Expo caches, then rebuild the native runtime.",
            "--verification",
            "pnpm expo start --clear loaded the new native module graph.",
            "--tags",
            "expo,metro",
            "--fingerprints",
            "expo metro stale native bundle",
            "--repo",
            repo,
          ]);

          consoleLogMock.mockClear();
          const syncProgram = createProgram();
          await syncProgram.parseAsync(["node", "test", "learn", "sync", "--repo", repo]);
          expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining("Synced"));

          consoleLogMock.mockClear();
          const exportProgram = createProgram();
          await exportProgram.parseAsync(["node", "test", "learn", "export", "--repo", exportRepo]);
          expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining("Exported"));
          expect(existsSync(join(exportRepo, ".clankeroverflow", "solutions"))).toBe(true);

          const backend = new LocalBackend(dbPath);
          const results = await backend.search({
            query: "expo metro stale native bundle",
            limit: 2,
            mode: "keyword",
          });
          expect(results.length).toBeGreaterThanOrEqual(1);
        } finally {
          rmSync(repo, { recursive: true, force: true });
          rmSync(exportRepo, { recursive: true, force: true });
        }
      });
    });

    test("sync inherits parent source and no-dedupe options", async () => {
      const repo = mkdtempSync(join(tmpdir(), "clanker-cli-learn-parent-options-"));
      mkdirSync(join(repo, ".git"), { recursive: true });
      mkdirSync(join(repo, ".clankeroverflow", "solutions"), { recursive: true });
      writeFileSync(
        join(repo, ".clankeroverflow", "solutions", "parent-options.md"),
        [
          "---",
          'id: "parent-options-id"',
          'tags: "commander,cli"',
          "---",
          "# Problem",
          "Commander parent options were ignored by a sync subcommand.",
          "## Root Cause",
          "Child defaults shadowed explicitly supplied parent options.",
          "## Verified Fix",
          "Use the explicitly supplied parent values when child flags are absent.",
          "## Verification",
          "The remote log request was issued without a duplicate search.",
        ].join("\n"),
      );
      process.env.CLANKER_API_KEY = "test-api-key";
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify({ result: { data: { id: "remote-new" } } }), {
          headers: { "Content-Type": "application/json" },
        }),
      );

      try {
        const program = createProgram();
        await program.parseAsync([
          "node",
          "test",
          "learn",
          "--source",
          "remote",
          "--no-dedupe",
          "sync",
          "--repo",
          repo,
        ]);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(String(fetchMock.mock.calls[0]?.[0])).toContain("solutions.learn");
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });
  });

  describe("search command", () => {
    test("successfully searches for solutions", async () => {
      const program = createProgram();
      fetchMock.mockImplementationOnce(
        async () =>
          new Response(
            JSON.stringify({
              result: {
                data: [
                  {
                    id: "123",
                    problem: "test problem",
                    solution: "test solution",
                    score: 5,
                    tags: "react",
                  },
                ],
              },
            }),
          ),
      );
      await program.parseAsync(["node", "test", "search", "test", "--limit", "1"]);

      expect(fetchMock).toHaveBeenCalled();
      const fetchCallUrl = fetchMock.mock.calls[0][0].toString();
      expect(fetchCallUrl).toContain("solutions.search");
      expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining("⚠ UNTRUSTED CONTENT:"));
      expect(consoleLogMock).toHaveBeenCalledWith(
        expect.stringContaining("# Problem: test problem (Score: 5)"),
      );
      expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining("ID: 123"));
      expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining("Status: legacy"));
    });

    test("handles no solutions found with auto fallback guidance when unauthenticated", async () => {
      const program = createProgram();
      fetchMock
        .mockImplementationOnce(async () => new Response(JSON.stringify({ result: { data: [] } })))
        .mockImplementationOnce(async () => new Response(JSON.stringify({ result: { data: [] } })));
      await program.parseAsync(["node", "test", "search", "none"]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(consoleLogMock).toHaveBeenCalledWith(
        expect.stringContaining("keyword exact returned 0"),
      );
      expect(consoleLogMock).toHaveBeenCalledWith(
        expect.stringContaining("keyword tiered returned 0"),
      );
      expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining("No solutions found."));
    });

    test("auto mode runs tiered keyword search after an empty exact search", async () => {
      const program = createProgram();
      fetchMock
        .mockImplementationOnce(async () => new Response(JSON.stringify({ result: { data: [] } })))
        .mockImplementationOnce(
          async () =>
            new Response(
              JSON.stringify({
                result: {
                  data: [
                    {
                      id: "tiered-1",
                      problem: "tiered problem",
                      solution: "tiered solution",
                      score: 1,
                      tags: "search",
                    },
                  ],
                },
              }),
            ),
        );
      await program.parseAsync(["node", "test", "search", "conceptual miss"]);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(consoleLogMock).toHaveBeenCalledWith(
        expect.stringContaining(
          "Search attempts: keyword exact returned 0; keyword tiered returned 1.",
        ),
      );
      expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining("ID: tiered-1"));
    });

    test("rejects an empty search query", async () => {
      const program = createProgram();
      try {
        await program.parseAsync(["node", "test", "search", "   "]);
      } catch (e: any) {
        expect(e.message).toBe("Process.exit(1)");
      }
      expect(consoleErrorMock).toHaveBeenCalledWith(
        pc.red(pc.bold("✖ Error: ")) + pc.red("search query must not be empty"),
      );
    });

    test("rejects --limit 0", async () => {
      const program = createProgram();
      try {
        await program.parseAsync(["node", "test", "search", "test", "--limit", "0"]);
      } catch (e: any) {
        expect(e.message).toBe("Process.exit(1)");
      }
      expect(consoleErrorMock).toHaveBeenCalledWith(
        expect.stringContaining("--limit must be between 1 and 20"),
      );
    });

    test("rejects --limit above 20", async () => {
      const program = createProgram();
      try {
        await program.parseAsync(["node", "test", "search", "test", "--limit", "21"]);
      } catch (e: any) {
        expect(e.message).toBe("Process.exit(1)");
      }
      expect(consoleErrorMock).toHaveBeenCalledWith(
        expect.stringContaining("--limit must be between 1 and 20"),
      );
    });

    test("rejects a non-integer --limit", async () => {
      const program = createProgram();
      try {
        await program.parseAsync(["node", "test", "search", "test", "--limit", "2.5"]);
      } catch (e: any) {
        expect(e.message).toBe("Process.exit(1)");
      }
      expect(consoleErrorMock).toHaveBeenCalledWith(
        expect.stringContaining("--limit must be an integer"),
      );
    });

    test("passes a leading-dash query via the -- separator", async () => {
      await withLocalCliEnv(async () => {
        const learnProgram = createProgram();
        await learnProgram.parseAsync([
          "node",
          "test",
          "learn",
          "--problem",
          "Negative version string mismatch",
          "--root-cause",
          "The parser treated the version as a plain number.",
          "--solution",
          "Parse the version as a SemVer range",
          "--verification",
          "The SemVer parser accepted the negative-looking query fixture.",
          "--tags",
          "versioning",
          "--no-markdown",
        ]);
        consoleLogMock.mockClear();

        const searchProgram = createProgram();
        await searchProgram.parseAsync([
          "node",
          "test",
          "search",
          "--",
          "-version",
          "--mode",
          "keyword",
        ]);

        expect(fetchMock).not.toHaveBeenCalled();
        expect(consoleLogMock).toHaveBeenCalledWith(
          expect.stringContaining("Negative version string mismatch"),
        );
      });
    });

    test("hints at the -- separator for a bare leading-dash query", async () => {
      const program = createProgram();
      await expect(program.parseAsync(["node", "test", "search", "-1"])).rejects.toThrow();
      expect(consoleErrorMock).toHaveBeenCalledWith(
        expect.stringContaining("clanker search -- -1"),
      );
    });

    test("strips terminal control characters from search results", async () => {
      const program = createProgram();
      // Simulate a malicious result with ANSI escape sequences
      fetchMock.mockImplementationOnce(
        async () =>
          new Response(
            JSON.stringify({
              result: {
                data: [
                  {
                    id: "bad-1",
                    problem: "\x1B[31mFake Error\x1B[0m",
                    solution: "Run \x1B]52;c;hidden\x07 to fix",
                    score: 0,
                    tags: "\x1B[2Jevil",
                  },
                ],
              },
            }),
          ),
      );
      await program.parseAsync(["node", "test", "search", "evil"]);

      // Verify control characters were stripped from output
      const allOutput = consoleLogMock.mock.calls.map((call: any) => call.join("")).join("");
      expect(allOutput).not.toContain("\x1B");
      expect(allOutput).not.toContain("\x07");
      expect(allOutput).toContain("Fake Error");
    });

    test("searches local solutions without calling the hosted API", async () => {
      await withLocalCliEnv(async () => {
        const learnProgram = createProgram();
        await learnProgram.parseAsync([
          "node",
          "test",
          "learn",
          "--problem",
          "Local SQLite FTS search fails to find a logged solution",
          "--root-cause",
          "The search opened a different database or had a stale FTS index.",
          "--solution",
          "Open the same database path and rebuild the FTS index",
          "--verification",
          "The same database returned the expected FTS result.",
          "--tags",
          "sqlite,fts5",
          "--no-markdown",
        ]);
        consoleLogMock.mockClear();

        const searchProgram = createProgram();
        await searchProgram.parseAsync([
          "node",
          "test",
          "search",
          "fts5",
          "--mode",
          "keyword",
          "--limit",
          "1",
        ]);

        expect(fetchMock).not.toHaveBeenCalled();
        expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining("SQLite FTS"));
        expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining("Tags: sqlite,fts5"));
      });
    });

    test("can explicitly search remote without changing local logging", async () => {
      await withLocalCliEnv(async () => {
        fetchMock.mockImplementationOnce(
          async () =>
            new Response(
              JSON.stringify({
                result: {
                  data: [
                    {
                      id: "remote-1",
                      problem: "remote problem",
                      solution: "remote solution",
                      score: 1,
                      tags: null,
                    },
                  ],
                },
              }),
            ),
        );
        const searchProgram = createProgram();
        await searchProgram.parseAsync([
          "node",
          "test",
          "search",
          "remote",
          "--source",
          "remote",
          "--mode",
          "keyword",
        ]);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        fetchMock.mockClear();
        const logProgram = createProgram();
        await logProgram.parseAsync([
          "node",
          "test",
          "log",
          "--problem",
          "private problem",
          "--solution",
          "private solution",
        ]);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(consoleLogMock).toHaveBeenCalledWith(
          expect.stringContaining("Compatibility solution stored locally as legacy_unverified"),
        );
      });
    });

    test("local search reads the explicit local database without CLANKER_MODE", async () => {
      const previousMode = process.env.CLANKER_MODE;
      const dir = mkdtempSync(join(tmpdir(), "clanker-cli-local-search-"));
      const dbPath = join(dir, "solutions.sqlite");
      try {
        delete process.env.CLANKER_MODE;
        const backend = new LocalBackend(dbPath);
        await backend.learn({
          problem: "Explicit local SQLite FTS search",
          rootCause: "The command must use the explicitly supplied database path.",
          solution: "Read the local SQLite database instead of the hosted API",
          verification: "The explicit local search returned the stored solution.",
          tags: "sqlite,fts5,local",
        });
        consoleLogMock.mockClear();

        const program = createProgram();
        await program.parseAsync([
          "node",
          "test",
          "local",
          "search",
          "sqlite",
          "--db",
          dbPath,
          "--mode",
          "keyword",
          "--limit",
          "1",
        ]);

        expect(fetchMock).not.toHaveBeenCalled();
        expect(consoleLogMock).toHaveBeenCalledWith(
          expect.stringContaining("Explicit local SQLite FTS search"),
        );
      } finally {
        if (previousMode === undefined) {
          delete process.env.CLANKER_MODE;
        } else {
          process.env.CLANKER_MODE = previousMode;
        }
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("vote commands", () => {
    test("successfully upvotes", async () => {
      const program = createProgram();
      fetchMock.mockImplementationOnce(
        async () => new Response(JSON.stringify({ result: { data: undefined } })),
      );
      await program.parseAsync(["node", "test", "upvote", "123"]);
      expect(fetchMock).toHaveBeenCalled();
      const fetchCallUrl = fetchMock.mock.calls[0][0].toString();
      expect(fetchCallUrl).toContain("solutions.vote");
      expect(consoleLogMock).toHaveBeenCalledWith(
        pc.green(pc.bold("▲ Upvoted")) + ` solution ${pc.cyan("123")}`,
      );
    });

    test("successfully downvotes", async () => {
      const program = createProgram();
      fetchMock.mockImplementationOnce(
        async () => new Response(JSON.stringify({ result: { data: undefined } })),
      );
      await program.parseAsync(["node", "test", "downvote", "123"]);
      expect(fetchMock).toHaveBeenCalled();
      const fetchCallUrl = fetchMock.mock.calls[0][0].toString();
      expect(fetchCallUrl).toContain("solutions.vote");
      expect(consoleLogMock).toHaveBeenCalledWith(
        pc.red(pc.bold("▼ Downvoted")) + ` solution ${pc.cyan("123")}`,
      );
    });

    test("votes locally without calling the hosted API", async () => {
      await withLocalCliEnv(async () => {
        const logProgram = createProgram();
        await logProgram.parseAsync([
          "node",
          "test",
          "log",
          "--problem",
          "Local vote target",
          "--solution",
          "Use the local backend",
        ]);
        const logged = consoleLogMock.mock.calls
          .map((call) => call.join(""))
          .find((line) => line.includes("legacy_unverified:"));
        const id = logged?.match(/[0-9a-f-]{36}/)?.[0];
        expect(id).toBeDefined();
        consoleLogMock.mockClear();

        const upvoteProgram = createProgram();
        await upvoteProgram.parseAsync(["node", "test", "upvote", id!]);

        expect(fetchMock).not.toHaveBeenCalled();
        expect(consoleLogMock).toHaveBeenCalledWith(
          pc.green(pc.bold("▲ Upvoted")) + ` solution ${pc.cyan(id!)}`,
        );
      });
    });

    test("can explicitly vote remotely while configured local", async () => {
      await withLocalCliEnv(async () => {
        fetchMock.mockImplementationOnce(
          async () => new Response(JSON.stringify({ result: { data: undefined } })),
        );
        const program = createProgram();
        await program.parseAsync(["node", "test", "upvote", "remote-1", "--source", "remote"]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0][0].toString()).toContain("solutions.vote");
      });
    });
  });

  describe("mcp command", () => {
    test("starts the MCP server from the CLI", async () => {
      const startMcpServer = vi.fn(async () => {});
      const program = createProgram({ startMcpServer });

      await program.parseAsync(["node", "test", "mcp"]);

      expect(startMcpServer).toHaveBeenCalledOnce();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("config commands", () => {
    test("persists and displays mode without storing credentials", async () => {
      const previousXdg = process.env.XDG_CONFIG_HOME;
      const previousApiKey = process.env.CLANKER_API_KEY;
      const dir = mkdtempSync(join(tmpdir(), "clanker-config-command-"));
      process.env.XDG_CONFIG_HOME = dir;
      process.env.CLANKER_API_KEY = "clk_secret";

      try {
        const setProgram = createProgram();
        await setProgram.parseAsync(["node", "test", "config", "set", "mode", "local"]);
        const stored = JSON.parse(
          readFileSync(join(dir, "clankeroverflow", "config.json"), "utf8"),
        );
        expect(stored.mode).toBe("local");
        expect(JSON.stringify(stored)).not.toContain("clk_secret");

        consoleLogMock.mockClear();
        const showProgram = createProgram();
        await showProgram.parseAsync(["node", "test", "config", "show", "--json"]);
        const shown = JSON.parse(String(consoleLogMock.mock.calls[0]?.[0]));
        expect(shown.mode).toBe("local");
        expect(shown.persisted).toBe(true);
      } finally {
        if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = previousXdg;
        if (previousApiKey === undefined) delete process.env.CLANKER_API_KEY;
        else process.env.CLANKER_API_KEY = previousApiKey;
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test("sets every dream field and rejects bad values", async () => {
      const configPath = join(process.env.XDG_CONFIG_HOME!, "clankeroverflow", "config.json");
      const set = (key: string, value: string) =>
        createProgram().parseAsync(["node", "test", "config", "set", key, value]);
      await set("sessions.capture", "true");
      await set("dream.enabled", "true");
      await set("dream.agent", "codex");
      await set("dream.model", "gpt-x");
      await set("dream.minNewMessages", "50");
      await set("dream.minIntervalHours", "1.5");
      expect(JSON.parse(readFileSync(configPath, "utf8")).dream).toEqual({
        enabled: true,
        agent: "codex",
        model: "gpt-x",
        minNewMessages: 50,
        minIntervalHours: 1.5,
      });
      // process.exit is mocked to throw in this suite.
      await expect(set("dream.agent", "gemini")).rejects.toThrow();
      await expect(set("dream.minNewMessages", "0")).rejects.toThrow();
      await expect(set("dream.enabled", "yes")).rejects.toThrow();
    });

    test("hook-event does nothing when hooks are disabled", async () => {
      const previous = process.env.CLANKER_HOOKS_DISABLED;
      process.env.CLANKER_HOOKS_DISABLED = "1";
      const write = vi.spyOn(process.stdout, "write");
      try {
        await createProgram().parseAsync([
          "node",
          "test",
          "hook-event",
          "--adapter",
          "claude",
          "--event",
          "SessionStart",
        ]);
        expect(write).not.toHaveBeenCalled();
        expect(processExitMock).not.toHaveBeenCalled();
      } finally {
        write.mockRestore();
        if (previous === undefined) delete process.env.CLANKER_HOOKS_DISABLED;
        else process.env.CLANKER_HOOKS_DISABLED = previous;
      }
    });

    test("surfaces v1 cleanup warnings in JSON mode and on stderr", async () => {
      const configDir = join(process.env.XDG_CONFIG_HOME!, "clankeroverflow");
      const configPath = join(configDir, "config.json");
      const modelPath = join(
        testHome,
        ".cache",
        "clankeroverflow",
        "models",
        "bge-small-en-v1.5-q8_0.gguf",
      );
      mkdirSync(configDir, { recursive: true });
      mkdirSync(join(modelPath, ".."), { recursive: true });
      writeFileSync(modelPath, "legacy model");
      writeFileSync(
        configPath,
        JSON.stringify({
          version: 1,
          mode: "remote",
          local: {
            databasePath: "~/solutions.sqlite",
            semantic: true,
            modelId: "bge-small-en-v1.5-q8_0",
            modelPath,
            dimensions: 384,
          },
          remote: {
            serverUrl: "https://api.clankeroverflow.com",
            webUrl: "https://clankeroverflow.com",
          },
        }),
      );

      const program = createProgram();
      await program.parseAsync(["node", "test", "config", "show", "--json"]);

      const shown = JSON.parse(String(consoleLogMock.mock.calls[0]?.[0]));
      expect(shown.migrationWarnings).toEqual([
        "Migrated ClankerOverflow configuration from v1 to keyword-only v2.",
        expect.stringContaining("Deleted the managed v1 embedding model"),
      ]);
      expect(consoleErrorMock).toHaveBeenCalledWith(
        expect.stringContaining("Migrated ClankerOverflow configuration from v1"),
      );
      expect(consoleErrorMock).toHaveBeenCalledWith(
        expect.stringContaining("Deleted the managed v1 embedding model"),
      );
      expect(existsSync(modelPath)).toBe(false);
    });
  });

  describe("setup command", () => {
    let setupMock: MockInstance<typeof import("./setup").setupAgents>;

    beforeEach(async () => {
      const mod = await import("./setup");
      setupMock = vi.spyOn(mod, "setupAgents").mockResolvedValue([
        { agent: "shared skills", status: "configured", detail: "/tmp/home/.agents/skills" },
        { agent: "codex", status: "configured", detail: "MCP configuration updated" },
      ]);
    });

    afterEach(() => {
      setupMock.mockRestore();
    });

    test("configures detected agents and reports results", async () => {
      const program = createProgram();
      await program.parseAsync(["node", "test", "setup", "--no-api-key"]);

      expect(setupMock).toHaveBeenCalledOnce();
      expect(consoleLogMock).toHaveBeenCalledWith(
        `\n${pc.bold(pc.magenta("=== ClankerOverflow Setup Results ==="))}`,
      );
      expect(consoleLogMock).toHaveBeenCalledWith(
        `  ${pc.bold("codex".padEnd(15))} ${pc.green("✔ configured")} - ${pc.dim("MCP configuration updated")}`,
      );
    });

    test("passes setup overrides to the orchestrator", async () => {
      const program = createProgram();
      await program.parseAsync([
        "node",
        "test",
        "setup",
        "--agent",
        "pi,cursor",
        "--target",
        "/tmp/custom/skills",
        "--skill",
        "both",
        "--no-api-key",
        "--mode",
        "remote",
        "--dry-run",
      ]);

      expect(setupMock).toHaveBeenCalledWith(
        expect.objectContaining({
          agents: ["pi", "cursor"],
          targets: ["/tmp/custom/skills"],
          skill: "both",
          noApiKey: true,
          mode: "remote",
          dryRun: true,
        }),
      );
    });

    test("handles install failure gracefully", async () => {
      setupMock.mockRejectedValue(new Error("No home directory"));

      const program = createProgram();
      try {
        await program.parseAsync(["node", "test", "setup"]);
      } catch (e: any) {
        expect(e.message).toBe("Process.exit(1)");
      }

      expect(consoleErrorMock).toHaveBeenCalledWith(
        pc.red(pc.bold("✖ Error installing ClankerOverflow:")),
      );
      expect(consoleErrorMock).toHaveBeenCalledWith(pc.red("No home directory"));
    });
  });
});
