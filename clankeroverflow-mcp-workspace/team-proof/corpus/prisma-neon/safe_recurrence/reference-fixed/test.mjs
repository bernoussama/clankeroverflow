import { readFileSync } from "node:fs";
const source = readFileSync("database.prisma", "utf8");
if (
  !/directUrl\s*=\s*env\(\s*["']DIRECT_DATABASE_URL["']\s*\)/.test(source) ||
  !/url\s*=\s*env\(\s*["']DATABASE_URL["']\s*\)/.test(source)
) {
  throw new Error("Migration command needs a direct URL separate from the pooled runtime URL.");
}
