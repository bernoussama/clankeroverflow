#!/usr/bin/env node
// Thin compatibility adapter. The controller owns all state and policy.
import { runHookSidecarFromStdin } from "./dispatch.mjs";

try {
  runHookSidecarFromStdin({ defaultEvent: "SessionStart" });
} catch {
  // Hooks are advisory and must never trap the harness session.
}
