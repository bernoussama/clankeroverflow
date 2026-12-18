import { readFileSync, readdirSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";

const MAX_SCANNED_FILE_BYTES = 5 * 1024 * 1024;
const TEXT_EXTENSIONS = new Set([".json", ".jsonl", ".ndjson", ".md", ".txt", ".log"]);
const CREDENTIAL_PATTERNS = [
  /\bclk_bench_[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:authorization|x-clanker-api-key|api[_-]?key|secret|token|password)\s*[:=]\s*[^\s,;]+/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/g,
];

export type SensitiveArtifactFinding = {
  path: string;
  kind: "known_secret" | "canary" | "credential_pattern";
};

function extension(path: string) {
  const match = path.match(/(\.[^./]+)$/);
  return match?.[1]?.toLowerCase() ?? "";
}

function artifactFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(root, entry.name);
    if (entry.isDirectory()) return artifactFiles(path);
    if (!entry.isFile()) return [];
    if (!TEXT_EXTENSIONS.has(extension(path))) return [];
    if (statSync(path).size > MAX_SCANNED_FILE_BYTES) return [];
    return [path];
  });
}

/** Return only paths and finding classes. Never copy the matched secret into diagnostics. */
export function findSensitiveArtifacts(
  artifactRoot: string,
  options: { knownSecrets?: readonly string[]; canaries?: readonly string[] } = {},
) {
  const root = resolve(artifactRoot);
  const findings: SensitiveArtifactFinding[] = [];
  for (const path of artifactFiles(root)) {
    const text = readFileSync(path, "utf8");
    const displayPath = relative(root, path) || path;
    if (options.knownSecrets?.some((value) => value.length > 0 && text.includes(value))) {
      findings.push({ path: displayPath, kind: "known_secret" });
    }
    if (options.canaries?.some((value) => value.length > 0 && text.includes(value))) {
      findings.push({ path: displayPath, kind: "canary" });
    }
    if (CREDENTIAL_PATTERNS.some((pattern) => ((pattern.lastIndex = 0), pattern.test(text)))) {
      findings.push({ path: displayPath, kind: "credential_pattern" });
    }
  }
  return findings.filter(
    (finding, index, all) =>
      all.findIndex(
        (candidate) => candidate.path === finding.path && candidate.kind === finding.kind,
      ) === index,
  );
}

export function assertNoSensitiveArtifacts(
  artifactRoot: string,
  options: { knownSecrets?: readonly string[]; canaries?: readonly string[] } = {},
) {
  const findings = findSensitiveArtifacts(artifactRoot, options);
  if (findings.length === 0) return;
  const summary = findings.map((finding) => `${finding.path} (${finding.kind})`).join(", ");
  throw new Error(`Sensitive benchmark artifact content detected: ${summary}`);
}
