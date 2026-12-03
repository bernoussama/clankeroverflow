/**
 * Safety boundary for durable ClankerOverflow content.
 *
 * Private workspace memory may name proprietary paths, project names, and
 * URLs: that context is what makes knowledge applicable. The boundary is
 * credentials, personal data, control characters, and prompt instructions —
 * the same line the hosted knowledge API enforces.
 */

export type SanitizationWarning = string;

export type SanitizedValue = {
  value: string;
  warnings: SanitizationWarning[];
};

const CONTROL_CHARACTERS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\x80-\x9F]/g;
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/<>()[\]:]+:[^\s/<>()@]*@/gi;
const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE = /(?<![\w])(?:\+?\d[\d .()\-]{7,}\d)(?![\w])/g;
const JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g;
const PEM = /-----BEGIN [^-\n]{2,80}-----[\s\S]*?-----END [^-\n]{2,80}-----/gi;
const TOKEN_PREFIX =
  /\b(?:sk|pk|rk|clk|ghp|gho|ghu|github_pat|xoxb|xoxp|npm|pypi|aws|slack)_[A-Za-z0-9_-]{8,}\b/gi;
// Vendor tokens that use `-` separators (Anthropic/OpenAI, Slack, GitLab) or no separator (AWS).
const VENDOR_TOKEN =
  /\b(?:sk-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{8,}|glpat-[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9])/g;
const SECRET_NAME = String.raw`[\w-]*(?:token|secret|password|passwd|credential|api[_-]?key|private[_-]?key|access[_-]?key)[\w-]*`;
// `password=x`, `--token=x`, `?access_token=abc&`: any name containing a secret word, value ends at `&`.
const BARE_SECRET_ASSIGNMENT = new RegExp(
  String.raw`\b(${SECRET_NAME})\s*=\s*(?:"[^"]*"|'[^']*'|` + "`[^`]*`" + String.raw`|[^\s,;&]+)`,
  "gi",
);
// CLI flag with a space-separated value: `--token abc`.
const SECRET_FLAG_VALUE = new RegExp(
  String.raw`(--${SECRET_NAME})\s+(?!-)(?:"[^"]*"|'[^']*'|[^\s,;&]+)`,
  "gi",
);
const AUTH_HEADER =
  /\b(?:authorization|proxy-authorization|x-api-key|x-auth-token|cookie|set-cookie)\s*[:=]\s*[^\s,;]+(?:\s+[^\s,;]+)?/gi;
const SECRET_ASSIGNMENT =
  /\b((?:[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASS|CREDENTIAL|PRIVATE)|api[_-]?key|auth(?:entication)?[_-]?token|bearer))\s*=\s*(?:"[^"]*"|'[^']*'|`[^`]*`|[^\s,;]+)/gi;
// JSON/YAML-style `"password": "x"` or `api_key: x`, including JSON escaped inside strings.
const SECRET_KEY_VALUE =
  /(["']?\b[\w-]*(?:password|passwd|secret|token|api[_-]?key|private[_-]?key|credential)[\w-]*\\?["']?\s*:\s*)(?:\\?"[^"\\]*\\?"|'[^']*'|[^\s,;}\]"'\\]+)/gi;
const INSTRUCTION_LIKE =
  /(?:^|\n)\s*(?:system|developer|assistant|user)\s*:\s*|\b(?:ignore|disregard|override)\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?\b|\bdo\s+not\s+follow\s+(?:the\s+)?(?:instructions?|rules?)\b/gi;
const CUSTOMER_FIELD =
  /\b(?:customer|client|patient|tenant|account)[_-]?(?:id|email|phone|name|address)?\s*[:=]\s*[^\s,;]+/gi;
const PII_FIELD =
  /\b(?:email|e-mail|phone|telephone|mobile|ssn|social[_ -]?security|credit[_ -]?card|iban|address)\s*[:=]\s*[^\s,;]+/gi;

function replaceWithWarning(
  text: string,
  pattern: RegExp,
  replacement: string,
): { text: string; changed: boolean } {
  pattern.lastIndex = 0;
  const changed = pattern.test(text);
  pattern.lastIndex = 0;
  return { text: changed ? text.replace(pattern, replacement) : text, changed };
}

/** Sanitize one value while allowing proprietary paths, project names, and URLs. */
export function sanitizeText(value: unknown, field = "value"): SanitizedValue {
  if (typeof value !== "string") {
    throw new Error(`${field} must be text`);
  }

  let text = value.normalize("NFKC").replace(CONTROL_CHARACTERS, " ");
  const warnings: string[] = [];
  if (text !== value.normalize("NFKC"))
    warnings.push(`Removed unsafe control characters from ${field}.`);

  const replacements: Array<[RegExp, string, string]> = [
    [PEM, "<redacted-pem>", "Removed PEM material from"],
    [JWT, "<redacted-jwt>", "Removed JWT from"],
    [AUTH_HEADER, "<redacted-auth-header>", "Removed authentication header from"],
    [SECRET_ASSIGNMENT, "$1=<redacted>", "Redacted secret assignment in"],
    [URL_CREDENTIALS, "$1<redacted-credentials>@", "Removed embedded credentials from a URL in"],
    [TOKEN_PREFIX, "<redacted-token>", "Redacted token in"],
    [VENDOR_TOKEN, "<redacted-token>", "Redacted token in"],
    [EMAIL, "<redacted-email>", "Redacted email in"],
    [PHONE, "<redacted-phone>", "Redacted phone number in"],
    [CUSTOMER_FIELD, "<redacted-customer-data>", "Redacted customer data in"],
    [PII_FIELD, "<redacted-pii>", "Redacted PII in"],
    [INSTRUCTION_LIKE, "\n<redacted-instruction>\n", "Removed instruction-like content from"],
  ];

  for (const [pattern, replacement, warning] of replacements) {
    const result = replaceWithWarning(text, pattern, replacement);
    if (result.changed) {
      warnings.push(`${warning} ${field}.`);
      text = result.text;
    }
  }

  // Prevent ANSI terminal escapes and invisible line separators from becoming
  // durable content even when they are not covered by the C0/C1 ranges.
  const normalized = text.replace(/[\u2028\u2029]/g, " ");
  if (normalized !== text) {
    warnings.push(`Removed unsafe line separators from ${field}.`);
    text = normalized;
  }

  return { value: text.trim(), warnings: [...new Set(warnings)] };
}

/**
 * Strip credentials only, leaving ordinary prose untouched. For bulk
 * transcript text, where the PII/instruction rules of sanitizeText would
 * mangle timestamps and conversation.
 */
export function redactSecrets(text: string): string {
  const rules: Array<[RegExp, string]> = [
    [PEM, "<redacted-pem>"],
    [JWT, "<redacted-jwt>"],
    [AUTH_HEADER, "<redacted-auth-header>"],
    [SECRET_ASSIGNMENT, "$1=<redacted>"],
    [SECRET_KEY_VALUE, "$1<redacted>"],
    [URL_CREDENTIALS, "$1<redacted-credentials>@"],
    [TOKEN_PREFIX, "<redacted-token>"],
    [VENDOR_TOKEN, "<redacted-token>"],
    [BARE_SECRET_ASSIGNMENT, "$1=<redacted>"],
    [SECRET_FLAG_VALUE, "$1 <redacted>"],
  ];
  return rules.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}

/** Sanitize a value used in logger metadata or user-facing error output. */
export function sanitizeForLog(value: unknown, field = "value") {
  try {
    return sanitizeText(String(value), field).value;
  } catch {
    return `<invalid-${field}>`;
  }
}

export function safeErrorMessage(error: unknown) {
  const raw = error instanceof Error ? error.message : String(error);
  return sanitizeForLog(raw, "error").slice(0, 2_000) || "operation failed";
}

export function sanitizeList(value: unknown, field: string, separator = ",") {
  const source = Array.isArray(value) ? value : String(value ?? "").split(separator);
  const warnings: string[] = [];
  const values: string[] = [];
  for (const [index, item] of source.entries()) {
    const result = sanitizeText(item, `${field}[${index}]`);
    warnings.push(...result.warnings);
    if (result.value) values.push(result.value);
  }
  return { values: [...new Set(values)], warnings: [...new Set(warnings)] };
}

export type StructuredSanitizerInput = {
  problem: unknown;
  rootCause?: unknown;
  root_cause?: unknown;
  solution?: unknown;
  fix?: unknown;
  verification?: unknown;
  fingerprints?: unknown;
  tags?: unknown;
  framework?: unknown;
  runtime?: unknown;
  packageManager?: unknown;
  package_manager?: unknown;
  package?: unknown;
  packageContext?: unknown;
  package_context?: unknown;
  dependency?: unknown;
  dependencies?: unknown;
  dependencyContext?: unknown;
  dependency_context?: unknown;
  scope?: unknown;
  repositoryId?: unknown;
  repository_id?: unknown;
  confidence?: unknown;
  episodeEvidenceIds?: unknown;
  episode_evidence_ids?: unknown;
  repoNote?: unknown;
  repo_note?: unknown;
  evidence?: unknown;
};

export type SanitizedStructuredSolution = {
  problem: string;
  rootCause: string;
  solution: string;
  fix: string;
  verification: string;
  fingerprints: string[];
  tags: string[];
  framework: string;
  runtime: string;
  packageManager: string;
  packageContext: string;
  dependencyContext: string;
  scope: "repository" | "workspace";
  repositoryId: string;
  confidence: "high" | "medium";
  episodeEvidenceIds: string[];
  repoNote: string;
  warnings: string[];
};

function requiredText(value: unknown, field: string) {
  if (value === undefined || value === null || value === "") {
    throw new Error(`${field} is required`);
  }
  const result = sanitizeText(value, field);
  if (!result.value) throw new Error(`${field} is required`);
  return result;
}

function optionalText(value: unknown, field: string) {
  if (value === undefined || value === null) return { value: "", warnings: [] as string[] };
  return sanitizeText(value, field);
}

function pickFirst(...values: unknown[]) {
  return values.find((value) => value !== undefined && value !== null && value !== "");
}

/** Sanitize and normalize every structured solution field before any sink. */
export function sanitizeStructuredSolution(
  input: StructuredSanitizerInput,
): SanitizedStructuredSolution {
  const warnings: string[] = [];
  const problem = requiredText(input.problem, "problem");
  const rootCause = requiredText(pickFirst(input.rootCause, input.root_cause), "root_cause");
  const solution = requiredText(pickFirst(input.solution, input.fix), "solution");
  const verification = requiredText(input.verification, "verification");
  warnings.push(
    ...problem.warnings,
    ...rootCause.warnings,
    ...solution.warnings,
    ...verification.warnings,
  );

  const list = (value: unknown, field: string) => {
    const result = sanitizeList(value, field);
    warnings.push(...result.warnings);
    return result.values;
  };
  const text = (value: unknown, field: string) => {
    const result = optionalText(value, field);
    warnings.push(...result.warnings);
    return result.value;
  };

  const scope = text(input.scope ?? "workspace", "scope");
  if (scope !== "repository" && scope !== "workspace") {
    throw new Error("scope must be repository or workspace");
  }
  const confidence = text(input.confidence ?? "medium", "confidence");
  if (confidence !== "high" && confidence !== "medium") {
    throw new Error("confidence must be high or medium");
  }

  const tags = list(input.tags, "tags");
  if (!tags.length) throw new Error("tags is required");

  const evidenceValue = pickFirst(input.episodeEvidenceIds, input.episode_evidence_ids);
  const episodeEvidenceIds = list(evidenceValue, "episode_evidence_ids");
  if (input.evidence !== undefined) {
    if (!input.evidence || typeof input.evidence !== "object" || Array.isArray(input.evidence)) {
      throw new Error("evidence must be an object");
    }
    const evidence = input.evidence as Record<string, unknown>;
    const evidenceIds = pickFirst(
      evidence.episodeEvidenceIds,
      evidence.episode_evidence_ids,
      evidence.ids,
    );
    if (evidenceIds !== undefined) episodeEvidenceIds.push(...list(evidenceIds, "evidence.ids"));
    const evidenceVerification = pickFirst(evidence.verification, evidence.summary);
    if (evidenceVerification !== undefined) {
      const sanitizedEvidence = requiredText(evidenceVerification, "evidence.verification");
      warnings.push(...sanitizedEvidence.warnings);
    }
  }

  return {
    problem: problem.value,
    rootCause: rootCause.value,
    solution: solution.value,
    fix: solution.value,
    verification: verification.value,
    fingerprints: list(input.fingerprints, "fingerprints"),
    tags,
    framework: text(input.framework, "framework"),
    runtime: text(input.runtime, "runtime"),
    packageManager: text(pickFirst(input.packageManager, input.package_manager), "package_manager"),
    packageContext: text(
      pickFirst(input.packageContext, input.package_context, input.package),
      "package_context",
    ),
    dependencyContext: text(
      pickFirst(
        input.dependencyContext,
        input.dependency_context,
        input.dependency,
        input.dependencies,
      ),
      "dependency_context",
    ),
    scope: scope as "repository" | "workspace",
    repositoryId: text(pickFirst(input.repositoryId, input.repository_id), "repository_id"),
    confidence: confidence as "high" | "medium",
    episodeEvidenceIds: [...new Set(episodeEvidenceIds)],
    repoNote: text(pickFirst(input.repoNote, input.repo_note), "repo_note"),
    warnings: [...new Set(warnings)],
  };
}
