import { describe, expect, it } from "vitest";

import { HOOKS_DISABLED_ENV } from "./paths";
import { claudeArgs, codexArgs, dreamEnv } from "./runners";

describe("claudeArgs", () => {
  it("skips user settings so the user's hooks and plugins do not fire in dream runs", () => {
    const args = claudeArgs("sonnet", {});
    const at = args.indexOf("--setting-sources");
    expect(at).toBeGreaterThan(-1);
    expect(args[at + 1]).toBe("project");
  });
});

describe("codexArgs", () => {
  it("ignores user config and clears MCP servers", () => {
    const args = codexArgs("", "/work", "/s.json", "/o.txt");
    expect(args).toContain("--ignore-user-config");
    const at = args.indexOf("-c");
    expect(args[at + 1]).toBe("mcp_servers={}");
    expect(args.at(-1)).toBe("-");
  });
});

describe("dreamEnv", () => {
  it("keeps basics and agent auth vars, drops everything else and CLANKER_*", () => {
    const env = dreamEnv({
      PATH: "/bin",
      HOME: "/h",
      LC_ALL: "C",
      XDG_CONFIG_HOME: "/h/.config",
      ANTHROPIC_API_KEY: "a",
      CLAUDE_CONFIG_DIR: "/c",
      OPENAI_API_KEY: "o",
      CODEX_HOME: "/x",
      GITHUB_TOKEN: "leak",
      AWS_SECRET_ACCESS_KEY: "leak",
      CLANKER_API_KEY: "leak",
      CLANKER_MODE: "remote",
    });
    expect(env).toEqual({
      PATH: "/bin",
      HOME: "/h",
      LC_ALL: "C",
      XDG_CONFIG_HOME: "/h/.config",
      ANTHROPIC_API_KEY: "a",
      CLAUDE_CONFIG_DIR: "/c",
      OPENAI_API_KEY: "o",
      CODEX_HOME: "/x",
      [HOOKS_DISABLED_ENV]: "1",
    });
  });
});
