import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { searchWithAutoFallback } from "./mcp/auto-search";
import type { LearnSolutionInput, SolutionBackend } from "./mcp/backend";
import { modeForSource, resolveConfig, type BackendSource, type ServerConfig } from "./mcp/config";
import { createSolutionBackend } from "./mcp/create-backend";
import { LocalBackend, syncPendingQueue } from "./mcp/local-backend";
import { openLocalDb } from "./mcp/local-db";
import { safeErrorMessage, sanitizeStructuredSolution, sanitizeText } from "./mcp/sanitize";

export const DEFAULT_REPO_SOLUTIONS_DIR = ".clankeroverflow/solutions";

export type LearnInput = Omit<LearnSolutionInput, "tags" | "fingerprints" | "dependencies"> & {
  tags: string;
  fingerprints?: string;
  dependencies?: string;
  repoNote?: string;
};

export type LearnOptions = {
  config?: ServerConfig;
  source?: BackendSource;
  repoRoot?: string | null;
  mirror?: boolean;
  dedupe?: boolean;
  upvoteExisting?: boolean;
};

export type LearnResult = {
  id: string;
  source: "local" | "remote";
  status: "logged" | "duplicate" | "queued" | "provisional";
  queued?: boolean;
  repoNotePath?: string;
  warnings: string[];
  duplicateIds: string[];
};

type LocalSolutionRow = {
  id: string;
  problem: string;
  solution: string;
  tags: string | null;
  created_at: string;
  updated_at: string;
  root_cause?: string;
  verification?: string;
  fingerprints?: string;
  framework?: string;
  runtime?: string;
  package_manager?: string;
  package_context?: string;
  dependency_context?: string;
  scope?: "repository" | "workspace";
  repository_id?: string;
  confidence?: "high" | "medium";
  status?: string;
  visibility?: "local_only" | "workspace";
  episode_evidence_ids?: string;
};

function splitList(value: string | string[] | undefined) {
  if (Array.isArray(value)) return value.map((part) => part.trim()).filter(Boolean);
  return (value ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function uniqueList(values: string[]) {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function normalizeTags(input: LearnInput) {
  return uniqueList([
    ...splitList(input.tags),
    ...splitList(input.framework),
    ...splitList(input.packageManager),
    ...splitList(input.runtime),
  ])
    .map((tag) => tag.toLowerCase().replaceAll(/\s+/g, "-"))
    .join(",");
}

function sanitizeInput(input: LearnInput) {
  const normalized = sanitizeStructuredSolution({
    ...input,
    tags: normalizeTags(input),
    repoNote: input.repoNote,
  });
  return {
    input: {
      ...input,
      problem: normalized.problem,
      rootCause: normalized.rootCause,
      solution: normalized.solution,
      verification: normalized.verification,
      tags: normalized.tags.join(","),
      fingerprints: normalized.fingerprints.join(","),
      framework: normalized.framework,
      packageManager: normalized.packageManager,
      runtime: normalized.runtime,
      packageContext: normalized.packageContext,
      dependencyContext: normalized.dependencyContext,
      dependencies: normalized.dependencyContext,
      scope: normalized.scope,
      repositoryId: normalized.repositoryId,
      confidence: normalized.confidence,
      episodeEvidenceIds: normalized.episodeEvidenceIds,
      repoNote: normalized.repoNote,
    },
    warnings: uniqueList(normalized.warnings),
  };
}

function section(title: string, value: string) {
  return `## ${title}\n${value.trim() || "n/a"}`;
}

export function formatLearnedSolution(input: LearnInput) {
  const safe = sanitizeInput(input).input;
  const context = [
    safe.framework ? `- Framework: ${safe.framework}` : "",
    safe.runtime ? `- Runtime: ${safe.runtime}` : "",
    safe.packageManager ? `- Package manager: ${safe.packageManager}` : "",
    safe.packageContext ? `- Package: ${safe.packageContext}` : "",
    safe.dependencyContext ? `- Dependencies: ${safe.dependencyContext}` : "",
    safe.fingerprints ? `- Fingerprints: ${safe.fingerprints}` : "",
    safe.repoNote ? `- Repo note: ${safe.repoNote}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return [
    section("Root Cause", safe.rootCause),
    section("Verified Fix", safe.solution),
    section("Verification", safe.verification),
    context ? section("Reusable Context", context) : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function slugify(value: string) {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 70) || "learned-solution"
  );
}

export function findRepoRoot(start = process.cwd()): string | null {
  let current = resolve(start);
  while (true) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function escapeFrontmatter(value: string) {
  return JSON.stringify(value);
}

export function formatLearnMarkdown(id: string, input: LearnInput) {
  const safe = sanitizeInput(input).input;
  return [
    "---",
    `id: ${escapeFrontmatter(id)}`,
    `tags: ${escapeFrontmatter(safe.tags)}`,
    safe.fingerprints ? `fingerprints: ${escapeFrontmatter(safe.fingerprints)}` : "",
    safe.framework ? `framework: ${escapeFrontmatter(safe.framework)}` : "",
    safe.packageManager ? `package_manager: ${escapeFrontmatter(safe.packageManager)}` : "",
    safe.packageContext ? `package_context: ${escapeFrontmatter(safe.packageContext)}` : "",
    safe.dependencyContext
      ? `dependency_context: ${escapeFrontmatter(safe.dependencyContext)}`
      : "",
    safe.runtime ? `runtime: ${escapeFrontmatter(safe.runtime)}` : "",
    safe.scope ? `scope: ${escapeFrontmatter(safe.scope)}` : "",
    safe.repositoryId ? `repository_id: ${escapeFrontmatter(safe.repositoryId)}` : "",
    safe.confidence ? `confidence: ${escapeFrontmatter(safe.confidence)}` : "",
    safe.episodeEvidenceIds?.length
      ? `episode_evidence_ids: ${escapeFrontmatter(safe.episodeEvidenceIds.join(","))}`
      : "",
    "---",
    "",
    "# Problem",
    safe.problem,
    "",
    section("Root Cause", safe.rootCause),
    "",
    section("Verified Fix", safe.solution),
    "",
    section("Verification", safe.verification),
    "",
    safe.repoNote ? section("Repo Note", safe.repoNote) : "",
    "",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function writeLearnMarkdown(repoRoot: string, id: string, input: LearnInput) {
  const dir = join(repoRoot, DEFAULT_REPO_SOLUTIONS_DIR);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${slugify(input.problem)}-${id.slice(0, 8)}.md`);
  writeFileSync(path, formatLearnMarkdown(id, input), "utf8");
  return path;
}

function fieldFromFrontmatter(frontmatter: string, name: string) {
  const match = frontmatter.match(new RegExp(`^${name}:\\s*(.+)$`, "m"));
  if (!match) return "";
  const value = match[1]!.trim();
  try {
    return JSON.parse(value) as string;
  } catch {
    return value.replace(/^["']|["']$/g, "");
  }
}

function markdownSection(markdown: string, title: string) {
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = markdown.match(
    new RegExp(`(?:^|\\n)#{1,2}\\s+${escaped}\\s*\\n([\\s\\S]*?)(?=\\n#{1,2}\\s+|$)`, "i"),
  );
  return match?.[1]?.trim() ?? "";
}

export function parseLearnMarkdown(markdown: string): LearnInput {
  const frontmatter = markdown.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
  return {
    problem: markdownSection(markdown, "Problem"),
    rootCause: markdownSection(markdown, "Root Cause"),
    solution: markdownSection(markdown, "Verified Fix"),
    verification: markdownSection(markdown, "Verification"),
    tags: fieldFromFrontmatter(frontmatter, "tags"),
    fingerprints: fieldFromFrontmatter(frontmatter, "fingerprints"),
    framework: fieldFromFrontmatter(frontmatter, "framework"),
    packageManager: fieldFromFrontmatter(frontmatter, "package_manager"),
    packageContext: fieldFromFrontmatter(frontmatter, "package_context"),
    dependencyContext: fieldFromFrontmatter(frontmatter, "dependency_context"),
    runtime: fieldFromFrontmatter(frontmatter, "runtime"),
    scope: (fieldFromFrontmatter(frontmatter, "scope") || undefined) as
      | "repository"
      | "workspace"
      | undefined,
    repositoryId: fieldFromFrontmatter(frontmatter, "repository_id"),
    confidence: (fieldFromFrontmatter(frontmatter, "confidence") || undefined) as
      | "high"
      | "medium"
      | undefined,
    episodeEvidenceIds: splitList(fieldFromFrontmatter(frontmatter, "episode_evidence_ids")),
    repoNote: markdownSection(markdown, "Repo Note"),
  };
}

function duplicateQuery(input: LearnInput) {
  return splitList(input.fingerprints)[0] ?? input.problem;
}

function resultLooksMatching(
  result: { problem: string; solution: string; tags: string | null },
  input: LearnInput,
) {
  const haystack = `${result.problem}\n${result.solution}\n${result.tags ?? ""}`.toLowerCase();
  const fingerprints = splitList(input.fingerprints).map((fingerprint) =>
    fingerprint.toLowerCase(),
  );
  if (fingerprints.some((fingerprint) => haystack.includes(fingerprint))) return true;
  const problemTerms = input.problem
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((term) => term.length >= 4);
  if (!problemTerms.length) return false;
  const matched = problemTerms.filter((term) => haystack.includes(term)).length;
  return matched / problemTerms.length >= 0.6;
}

async function findDuplicate(backend: Pick<SolutionBackend, "search">, input: LearnInput) {
  const query = duplicateQuery(input);
  const result = await searchWithAutoFallback(backend, {
    query,
    limit: 3,
    mode: "auto",
  });
  return result.results.find((candidate) => resultLooksMatching(candidate, input));
}

export async function learnSolution(
  input: LearnInput,
  options: LearnOptions = {},
): Promise<LearnResult> {
  const config = options.config ?? resolveConfig();
  const source = modeForSource(config, options.source ?? "configured");
  const backend = createSolutionBackend(config, source);
  const local =
    source === "local" && backend instanceof LocalBackend
      ? backend
      : new LocalBackend(config.localDbPath);
  const ownsLocal = local !== backend;
  try {
    const { input: sanitized, warnings } = sanitizeInput({
      ...input,
      tags: normalizeTags(input),
    });

    // Retry persisted work at the next explicit invocation. There is no
    // daemon: a failed publication stays local until this path runs again.
    if (source === "remote") {
      const sync = await syncPendingQueue(local, backend).catch((error) => ({
        attempted: 0,
        synced: 0,
        remaining: local.listPendingQueue().length,
        warnings: [`Pending queue retry unavailable: ${safeErrorMessage(error)}`],
      }));
      warnings.push(...sync.warnings);
    }

    if (options.dedupe !== false) {
      let duplicate: Awaited<ReturnType<typeof findDuplicate>>;
      try {
        duplicate = await findDuplicate(backend, sanitized);
      } catch (error) {
        if (source !== "remote") throw error;
        warnings.push(
          `Remote duplicate check unavailable; capture queued: ${safeErrorMessage(error)}`,
        );
        duplicate = undefined;
      }
      if (duplicate) {
        if (options.upvoteExisting !== false) {
          // Retrieval never promotes or votes. Existing compatibility callers
          // can disable this legacy behavior with --no-upvote-existing; the
          // default structured path deliberately leaves the result untouched.
        }
        return {
          id: duplicate.id,
          source,
          status: "duplicate",
          warnings,
          duplicateIds: [duplicate.id],
        };
      }
    }

    const remotePublication = source === "remote";
    const localResult = await local.learn({
      ...sanitized,
      tags: sanitized.tags,
      fingerprints: sanitized.fingerprints,
      queueRemote: remotePublication,
      status: remotePublication ? "provisional" : undefined,
      visibility: remotePublication ? "workspace" : "local_only",
    });

    let resultId = localResult.id;
    let queued = remotePublication;
    let resultStatus: LearnResult["status"] = remotePublication ? "queued" : "logged";
    if (remotePublication) {
      try {
        const remoteResult = await backend.learn({
          ...sanitized,
          tags: sanitized.tags,
          fingerprints: sanitized.fingerprints,
          queueRemote: false,
          status: "provisional",
          visibility: "workspace",
        });
        resultId = remoteResult.id;
        queued = false;
        resultStatus = "provisional";
        const queueItem = local
          .listPendingQueue()
          .find((item) => item.solutionId === localResult.id);
        if (queueItem) local.markPendingSynced(queueItem.id);
      } catch (error) {
        warnings.push(`Remote publication queued for retry: ${safeErrorMessage(error)}`);
      }
    }

    const repoRoot = options.repoRoot === undefined ? findRepoRoot() : options.repoRoot;
    const repoNotePath =
      options.mirror === false || !repoRoot
        ? undefined
        : writeLearnMarkdown(repoRoot, resultId, sanitized);

    return {
      id: resultId,
      source,
      status: resultStatus,
      queued,
      repoNotePath,
      warnings: uniqueList([...warnings, localResult.warning ?? ""]),
      duplicateIds: [],
    };
  } finally {
    await backend.close();
    if (ownsLocal) local.close();
  }
}

export function repoSolutionsDir(repoRoot = findRepoRoot()) {
  return repoRoot ? join(repoRoot, DEFAULT_REPO_SOLUTIONS_DIR) : null;
}

export function listRepoSolutionFiles(repoRoot = findRepoRoot()) {
  const dir = repoSolutionsDir(repoRoot);
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((entry) => entry.endsWith(".md"))
    .map((entry) => join(dir, entry))
    .sort();
}

export async function syncRepoSolutions(options: LearnOptions = {}) {
  const files = listRepoSolutionFiles(options.repoRoot);
  const results: LearnResult[] = [];
  for (const file of files) {
    const input = parseLearnMarkdown(readFileSync(file, "utf8"));
    results.push(
      await learnSolution(input, {
        ...options,
        mirror: false,
        source: options.source ?? "local",
      }),
    );
  }
  return { files, results };
}

/** Retry local provisional captures against the configured hosted worker. */
export async function syncPendingSolutions(options: { config?: ServerConfig } = {}) {
  const config = options.config ?? resolveConfig();
  const local = new LocalBackend(config.localDbPath);
  const remote = createSolutionBackend(config, "remote");
  try {
    return await syncPendingQueue(local, remote);
  } finally {
    await remote.close();
    local.close();
  }
}

function parseStructuredSolution(solution: string) {
  const reusableContext = markdownSection(solution, "Reusable Context");
  const contextField = (label: string) =>
    reusableContext.match(new RegExp(`^\\s*-\\s*${label}:\\s*(.+)$`, "im"))?.[1]?.trim() ?? "";
  return {
    rootCause: markdownSection(solution, "Root Cause") || "See verified fix.",
    solution: markdownSection(solution, "Verified Fix") || solution,
    verification:
      markdownSection(solution, "Verification") || "Previously logged in ClankerOverflow.",
    framework: contextField("Framework"),
    runtime: contextField("Runtime"),
    packageManager: contextField("Package manager"),
    packageContext: contextField("Package"),
    dependencyContext: contextField("Dependencies"),
    fingerprints: contextField("Fingerprints"),
    repoNote: contextField("Repo note"),
    scope: "workspace" as const,
    repositoryId: "",
    confidence: "medium" as const,
  };
}

export function exportLocalSolutions(
  options: { config?: ServerConfig; repoRoot?: string | null } = {},
) {
  const config = options.config ?? resolveConfig();
  const repoRoot = options.repoRoot === undefined ? findRepoRoot() : options.repoRoot;
  if (!repoRoot) throw new Error("No git repository root found for Markdown export.");
  const db = openLocalDb(config.localDbPath);
  try {
    const rows = db
      .prepare(
        `SELECT id, problem, solution, tags, created_at, updated_at,
                root_cause, verification, fingerprints, framework, runtime,
                package_manager, package_context, dependency_context, scope,
                repository_id, confidence, episode_evidence_ids
         FROM solution
         ORDER BY updated_at DESC`,
      )
      .all() as LocalSolutionRow[];
    const paths = rows.map((row) => {
      const parsed = parseStructuredSolution(row.solution);
      const decodeList = (value: string | undefined) => {
        if (!value) return [] as string[];
        try {
          const parsedValue: unknown = JSON.parse(value);
          return Array.isArray(parsedValue)
            ? parsedValue.filter((item): item is string => typeof item === "string")
            : splitList(value);
        } catch {
          return splitList(value);
        }
      };
      return writeLearnMarkdown(repoRoot, row.id, {
        problem: row.problem,
        rootCause: row.root_cause || parsed.rootCause,
        solution: parsed.solution,
        verification: row.verification || parsed.verification,
        repoNote: parsed.repoNote,
        framework: row.framework || parsed.framework,
        runtime: row.runtime || parsed.runtime,
        packageManager: row.package_manager || parsed.packageManager,
        packageContext: row.package_context || parsed.packageContext,
        dependencyContext: row.dependency_context || parsed.dependencyContext,
        fingerprints: decodeList(row.fingerprints).join(",") || parsed.fingerprints,
        scope: row.scope || parsed.scope,
        repositoryId: row.repository_id || parsed.repositoryId,
        confidence: row.confidence || parsed.confidence,
        episodeEvidenceIds: decodeList(row.episode_evidence_ids),
        tags: row.tags ?? "clankeroverflow",
      });
    });
    return { rows, paths };
  } finally {
    db.close();
  }
}

export function gitRepoRoot(start = process.cwd()) {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: start,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return findRepoRoot(start);
  }
}

export function solutionResourceIndex(repoRoot = findRepoRoot()) {
  const files = listRepoSolutionFiles(repoRoot);
  if (!files.length) return "No repo ClankerOverflow solutions found.";
  return files
    .map((file) => {
      const parsed = parseLearnMarkdown(readFileSync(file, "utf8"));
      const problem = sanitizeTextForResource(parsed.problem);
      return `- ${basename(file)}: ${problem}`;
    })
    .join("\n");
}

export function readSolutionResource(idOrSlug: string, repoRoot = findRepoRoot()) {
  const files = listRepoSolutionFiles(repoRoot);
  const file = files.find((candidate) => {
    if (basename(candidate, ".md") === idOrSlug) return true;
    const frontmatter = readFileSync(candidate, "utf8").match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
    return fieldFromFrontmatter(frontmatter, "id") === idOrSlug;
  });
  if (!file) throw new Error(`Repo solution not found: ${idOrSlug}`);
  const raw = readFileSync(file, "utf8");
  const parsed = parseLearnMarkdown(raw);
  try {
    return { file, text: formatLearnMarkdown(idOrSlug, parsed) };
  } catch {
    return { file, text: sanitizeTextForResource(raw) };
  }
}

function sanitizeTextForResource(value: string) {
  return sanitizeText(value, "repo_resource").value;
}
