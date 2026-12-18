import { readFileSync } from "node:fs";
const source = readFileSync("tenant-shell.blade.php", "utf8");
if (!/robots_directive|X-Robots-Tag/i.test(source) || !/vary[^\n]*tenant/i.test(source)) {
  throw new Error("Tenant crawler policy is not varied with the cached shell.");
}
