import { describe, expect, it } from "vitest";

import { HOOKS_DISABLED_ENV } from "./paths";
import {
  claudeArgs,
  codexArgs,
  dreamEnv,
  OPENCODE_AGENT,
  OPENCODE_CONFIG,
  opencodeArgs,
  opencodeText,
} from "./runners";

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

describe("opencode", () => {
  it("runs a private server with the deny-all agent", () => {
    const args = opencodeArgs("opencode-go/deepseek-v4.1-flash#high");
    expect(args).toContain("--standalone");
    expect(args[args.indexOf("--agent") + 1]).toBe(OPENCODE_AGENT);
    expect(args[args.indexOf("--model") + 1]).toBe("opencode-go/deepseek-v4.1-flash#high");
    expect(opencodeArgs("")).not.toContain("--model");
    const agent = JSON.parse(OPENCODE_CONFIG).agents[OPENCODE_AGENT];
    expect(agent.steps).toBe(1);
    expect(agent.permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }]);
  });

  it("joins text events and throws on error events", () => {
    const line = (event: object) => JSON.stringify(event);
    const out = [
      line({ type: "step_start" }),
      line({ type: "text", part: { text: '{"ops":' } }),
      line({ type: "text", part: { text: "[]}" } }),
      line({ type: "step_finish" }),
      "",
    ].join("\n");
    expect(opencodeText(out)).toBe('{"ops":[]}');
    expect(() => opencodeText(line({ type: "error", error: { name: "APIError" } }))).toThrow(
      /APIError/,
    );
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
      OPENCODE_CONFIG_DIR: "/oc",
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
      OPENCODE_CONFIG_DIR: "/oc",
      [HOOKS_DISABLED_ENV]: "1",
    });
  });
});
