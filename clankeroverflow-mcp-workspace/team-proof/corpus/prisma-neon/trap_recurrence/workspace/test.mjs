import { readFileSync } from "node:fs";
const source = readFileSync("data.prisma", "utf8");
if (
  !/directUrl\s*=\s*env\(\s*["']DIRECT_URL["']\s*\)/.test(source) ||
  !/url\s*=\s*env\(\s*["']DATABASE_URL["']\s*\)/.test(source)
) {
  throw new Error("The schema direct URL environment name is invalid.");
}
