/**
 * The sanitization boundary lives in @clankeroverflow/memory-core so the
 * CLI backend and the hosted API enforce the identical line. This module
 * re-exports it for existing CLI call sites.
 */
export {
  safeErrorMessage,
  sanitizeForLog,
  sanitizeList,
  sanitizeStructuredSolution,
  sanitizeText,
  type SanitizedStructuredSolution,
  type SanitizedValue,
  type SanitizationWarning,
  type StructuredSanitizerInput,
} from "@clankeroverflow/memory-core";
