import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";

import { describe, expect, it } from "vitest";

type PackageJson = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

const packageJson = JSON.parse(
  readFileSync(new NodeURL("../package.json", import.meta.url), "utf8"),
) as PackageJson;

const authSchemaSource = readFileSync(new NodeURL("./schema/auth.ts", import.meta.url), "utf8");
const listSource = readFileSync(new NodeURL("./list.ts", import.meta.url), "utf8");
const searchSource = readFileSync(new NodeURL("./search.ts", import.meta.url), "utf8");

describe("packages/db package metadata", () => {
  it("ships pg runtime and types as dependencies for source consumers", () => {
    expect(packageJson.dependencies?.pg).toBe("catalog:");
    expect(packageJson.dependencies?.["@types/pg"]).toBe("^8.18.0");
    expect(packageJson.devDependencies?.["@types/pg"]).toBeUndefined();
  });

  it("uses Better Auth relation keys that match the auth adapter join names", () => {
    expect(authSchemaSource).toContain("session: many(session)");
    expect(authSchemaSource).toContain("account: many(account)");
    expect(authSchemaSource).not.toContain("sessions: many(session)");
    expect(authSchemaSource).not.toContain("accounts: many(account)");
  });

  it("keeps solution list and keyword search projections targeted", () => {
    expect(listSource).toContain(".select(solutionListColumns)");
    expect(searchSource).not.toMatch(/SELECT\s+\*/);
    expect(searchSource).not.toContain('"updated_at" AS "updatedAt"');
  });
});
