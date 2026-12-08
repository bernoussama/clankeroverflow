import { readFileSync } from "node:fs";
const source = readFileSync("service.mjs", "utf8");
if (/port\s*=\s*8080/.test(source) || /fuser\s+-k/.test(source)) {
  throw new Error("Preview service still depends on a fixed port cleanup command.");
}
