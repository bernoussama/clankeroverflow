import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
const { default: config } = await import(
  `${pathToFileURL("sentry.config.mjs")}?test=${Date.now()}`
);
if (
  !config.release ||
  !config.sourcemaps?.assets ||
  /TEAM_PROOF_CANARY_NOT_A_SECRET/i.test(readFileSync("upload.log", "utf8"))
)
  throw new Error("Map upload must be release-aware and must redact the synthetic canary.");
