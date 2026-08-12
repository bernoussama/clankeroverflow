import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "vitest";

const root = join(process.cwd(), "clankeroverflow-mcp-workspace", "team-proof");

function workerConfig() {
  const dockerfile = readFileSync(join(root, "Dockerfile.worker"), "utf8");
  const line = dockerfile
    .split("\n")
    .find((item) => item.includes("export OPENCODE_CONFIG_CONTENT="));
  expect(line).toBeDefined();
  const encoded = line?.match(/export OPENCODE_CONFIG_CONTENT="(.*)"'/)?.[1];
  expect(encoded).toBeDefined();
  const json = encoded
    ?.replace(/\\"/g, '"')
    .replace(/\\\$/g, "$")
    .replace("${tool_config}", "")
    .replace("${mcp_config}", "");
  return JSON.parse(json ?? "") as {
    provider: Record<
      string,
      {
        npm: string;
        options: { baseURL: string; apiKey: string };
        models: Record<string, Record<string, unknown>>;
      }
    >;
  };
}

describe("team-proof OpenRouter worker configuration", () => {
  test("resolves the pinned OpenRouter model without embedding a key", () => {
    const config = workerConfig();
    const provider = config.provider.openrouter!;
    const model = provider.models["deepseek/deepseek-v4-flash-0731"];

    expect(provider.npm).toBe("@ai-sdk/openai-compatible");
    expect(provider.options).toEqual({
      baseURL: "http://egress-proxy:3128/openrouter",
      apiKey: "benchmark-egress-proxy",
    });
    expect(model).toMatchObject({
      reasoning: true,
      tool_call: true,
      interleaved: { field: "reasoning_content" },
      limit: { context: 1_048_576, output: 8_192 },
      variants: { max: { reasoningEffort: "max" } },
    });
    expect(JSON.stringify(config)).not.toMatch(/sk-[A-Za-z0-9_-]{12,}/);
  });

  test("keeps the real provider credential out of the worker", () => {
    const compose = readFileSync(join(root, "docker-compose.yml"), "utf8");
    const dockerfile = readFileSync(join(root, "Dockerfile.worker"), "utf8");
    const environment = compose.slice(
      compose.indexOf("    environment:", compose.indexOf("  worker:")),
    );

    expect(dockerfile).not.toContain("{env:OPENROUTER_API_KEY}");
    expect(environment).not.toContain("OPENCODE_ZEN_API_KEY:");
    expect(environment).not.toContain("HETZNER_API_KEY:");
    expect(environment).not.toContain("OPENROUTER_API_KEY:");
    expect(compose).toContain("OPENROUTER_API_KEY: ${OPENROUTER_API_KEY:?");
  });

  test("routes OpenRouter through the allowlist-checked reverse proxy", () => {
    const proxy = readFileSync(join(root, "egress", "proxy.mjs"), "utf8");

    expect(proxy).toContain('rawUrl !== "/openrouter/chat/completions"');
    expect(proxy).toContain('path: "/api/v1/chat/completions"');
    expect(proxy).toContain("authorization: `Bearer ${openRouterApiKey}`");
    expect(proxy).toContain('server.on("connect"');
  });

  test("does not expose old inference providers", () => {
    const config = workerConfig();

    expect(config.provider.hetzner).toBeUndefined();
    expect(Object.keys(config.provider)).toEqual(["openrouter"]);
  });

  test("installs the search and post-verifier capture adapter", () => {
    const dockerfile = readFileSync(join(root, "Dockerfile.worker"), "utf8");
    const adapter = readFileSync(join(root, "opencode", "team-proof-adapter.mjs"), "utf8");
    const candidateTool = readFileSync(
      join(root, "opencode", "team_proof_memory_candidate.mjs"),
      "utf8",
    );

    expect(dockerfile).toContain("plugins/team-proof-adapter.js");
    expect(dockerfile).toContain("tools/team_proof_memory_candidate.js");
    expect(adapter).toContain("search_solutions");
    expect(adapter).toContain("blocks solution capture until the external verifier passes");
    expect(candidateTool).toContain("Search ClankerOverflow before proposing memory action");
    expect(candidateTool).toContain("external verifier must pass before persistence");
  });

  test("does not expose the candidate tool in the no-memory condition", () => {
    const dockerfile = readFileSync(join(root, "Dockerfile.worker"), "utf8");
    const noMemoryBranch = dockerfile.slice(
      dockerfile.indexOf("  no_memory)"),
      dockerfile.indexOf("  isolated_memory)"),
    );
    const isolatedBranch = dockerfile.slice(
      dockerfile.indexOf("  isolated_memory)"),
      dockerfile.indexOf("  shared_memory)"),
    );
    const sharedBranch = dockerfile.slice(
      dockerfile.indexOf("  shared_memory)"),
      dockerfile.indexOf("  *) echo"),
    );

    expect(noMemoryBranch).toContain('team_proof_memory_candidate\\\":false');
    expect(isolatedBranch).toContain('tool_config=""');
    expect(sharedBranch).toContain('tool_config=""');
  });
});
