import { readFileSync } from "node:fs";
if (!/noarchive|X-Robots-Tag/i.test(readFileSync("shell.blade.php", "utf8"))) {
  throw new Error("Crawler directive is missing from the server-rendered shell.");
}
