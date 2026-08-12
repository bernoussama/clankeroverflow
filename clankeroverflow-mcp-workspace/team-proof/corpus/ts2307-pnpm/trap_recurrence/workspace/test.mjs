import { readFileSync } from "node:fs";
const manifest = JSON.parse(readFileSync("package.json", "utf8"));
if (!manifest.exports?.["./format"])
  throw new Error("The imported format subpath is not exported.");
