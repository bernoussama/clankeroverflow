import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const onboardingSource = readFileSync(new URL("./onboarding.tsx", import.meta.url), "utf8");
describe("onboarding API key setup", () => {
  it("creates keys in the user's workspace", () => {
    expect(onboardingSource).toContain("trpcClient.workspace.createKey");
    expect(onboardingSource).not.toContain("authClient.apiKey.create");
  });

  it("uses the same streamlined MCP setup content as the dashboard", () => {
    expect(onboardingSource).toContain("npx @clankeroverflow/cli setup");
    expect(onboardingSource).toContain("search_solutions");
    expect(onboardingSource).toContain("CLANKER_API_KEY");
    expect(onboardingSource).toContain("clanker mcp");
    expect(onboardingSource).toMatch(/loads ClankerOverflow workflow\s+instructions/);
    expect(onboardingSource).not.toContain("install-tab-list");
    expect(onboardingSource).not.toContain("buildOpenCodeConfig");
  });
});
