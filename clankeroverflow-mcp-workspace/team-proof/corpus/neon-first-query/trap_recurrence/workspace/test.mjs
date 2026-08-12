import { readFileSync } from "node:fs";
if (!/checkPermission|permission/i.test(readFileSync("permissions.mjs", "utf8"))) {
  throw new Error("Preview permission failures need a permission preflight, not retries.");
}
