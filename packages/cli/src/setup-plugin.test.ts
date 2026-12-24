import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { getOpenCodePluginPath } from "./setup";

describe("opencode checkpoint plugin install", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });

  test("the bundled plugin ships with the package and reaches the plugin directory", async () => {
    const bundled = join(__dirname, "../plugins/opencode/clankeroverflow-checkpoint.mjs");
    expect(existsSync(bundled)).toBe(true);
    const source = readFileSync(bundled, "utf8");
    expect(source).toContain("session.idle");
    expect(source).toContain("clanker");
    expect(source).toContain("Stop");

    const home = mkdtempSync(join(tmpdir(), "clanker-plugin-home-"));
    directories.push(home);
    const pluginPath = getOpenCodePluginPath(home, {});
    expect(pluginPath).toContain(join(".config", "opencode", "plugin"));
    expect(pluginPath.endsWith("clankeroverflow-checkpoint.mjs")).toBe(true);
  });
});
