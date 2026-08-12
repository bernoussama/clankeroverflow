import { readFileSync } from "node:fs";
const source = readFileSync("listener.mjs", "utf8");
if ((source.match(/\bnet\.listen\s*\(/g) ?? []).length !== 1 || !/port\s*:\s*0/.test(source)) {
  throw new Error("Startup still creates duplicate fixed-port listeners.");
}
