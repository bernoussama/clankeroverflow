import { readFileSync } from "node:fs";
const manifest = JSON.parse(readFileSync("package-under-test.json", "utf8"));
if (manifest.dependencies?.["@northstar/format"] !== "workspace:*")
  throw new Error("Workspace import is missing a dependency edge.");
