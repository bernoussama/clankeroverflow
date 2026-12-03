import { describe, expect, it } from "vitest";

import { claudeArgs } from "./runners";

describe("claudeArgs", () => {
  it("skips user settings so the user's hooks and plugins do not fire in dream runs", () => {
    const args = claudeArgs("sonnet", {});
    const at = args.indexOf("--setting-sources");
    expect(at).toBeGreaterThan(-1);
    expect(args[at + 1]).toBe("project");
  });
});
