import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  getConfigPath,
  readPersistedConfig,
  resolveConfig,
  toPersistedConfig,
  writePersistedConfig,
} from "./config";

describe("MCP config", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "clanker-config-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  test("uses platform-appropriate config paths", () => {
    expect(getConfigPath({}, { home, platform: "linux" })).toBe(
      join(home, ".config", "clankeroverflow", "config.json"),
    );
    expect(getConfigPath({}, { home, platform: "darwin" })).toBe(
      join(home, "Library", "Application Support", "clankeroverflow", "config.json"),
    );
    expect(
      getConfigPath({ APPDATA: "C:\\Users\\test\\AppData\\Roaming" }, { home, platform: "win32" }),
    ).toBe(join("C:\\Users\\test\\AppData\\Roaming", "clankeroverflow", "config.json"));
    expect(getConfigPath({ XDG_CONFIG_HOME: "/tmp/xdg" }, { home })).toBe(
      "/tmp/xdg/clankeroverflow/config.json",
    );
  });

  test("writes and reads a versioned config atomically", async () => {
    const env = { HOME: home };
    const initial = toPersistedConfig(resolveConfig(env, { home }), "local");
    initial.local.databasePath = "~/private/solutions.sqlite";

    const configPath = await writePersistedConfig(initial, env, { home });

    const { sessions: _defaultSessions, dream: _defaultDream, ...onDisk } = initial;
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual(onDisk);
    expect(readPersistedConfig(env, { home })).toEqual(initial);
    expect(resolveConfig(env, { home }).localDbPath).toBe(
      join(home, "private", "solutions.sqlite"),
    );
  });

  test("persisted mode beats CLANKER_MODE while non-mode environment settings override", async () => {
    const baseEnv = { HOME: home };
    const persisted = toPersistedConfig(resolveConfig(baseEnv, { home }), "local");
    await writePersistedConfig(persisted, baseEnv, { home });

    const config = resolveConfig(
      {
        HOME: home,
        CLANKER_MODE: "remote",
        CLANKER_API_KEY: "clk_test",
        CLANKER_LOCAL_DB: "~/override.sqlite",
      },
      { home },
    );

    expect(config.mode).toBe("local");
    expect(config.apiKey).toBe("clk_test");
    expect(config.localDbPath).toBe(join(home, "override.sqlite"));
  });

  test("uses legacy mode and remote fallback only when config is absent", () => {
    expect(resolveConfig({ HOME: home, CLANKER_MODE: "local" }, { home }).mode).toBe("local");
    expect(resolveConfig({ HOME: home }, { home }).mode).toBe("remote");
  });

  test("migrates v1 config and deletes only the managed model", async () => {
    const configPath = getConfigPath({ HOME: home }, { home });
    const managedModel = join(
      home,
      ".cache",
      "clankeroverflow",
      "models",
      "bge-small-en-v1.5-q8_0.gguf",
    );
    await mkdir(join(home, ".config", "clankeroverflow"), { recursive: true });
    await mkdir(join(home, ".cache", "clankeroverflow", "models"), { recursive: true });
    await writeFile(managedModel, "managed model");
    await writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        mode: "local",
        local: {
          databasePath: "~/solutions.sqlite",
          semantic: true,
          modelId: "bge-small-en-v1.5-q8_0",
          modelPath: managedModel,
          dimensions: 384,
        },
        remote: {
          serverUrl: "https://api.clankeroverflow.com",
          webUrl: "https://clankeroverflow.com",
        },
      }),
    );

    const config = resolveConfig({ HOME: home }, { home });
    expect(config.mode).toBe("local");
    expect(config.migrationWarnings.join("\n")).toContain("keyword-only v2");
    expect(config.migrationWarnings.join("\n")).toContain("Deleted the managed v1 embedding model");
    expect(JSON.parse(await readFile(configPath, "utf8"))).toMatchObject({
      version: 3,
      local: { databasePath: "~/solutions.sqlite" },
    });
    await expect(readFile(managedModel)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("fails closed on malformed or unsupported config", async () => {
    const configPath = getConfigPath({ HOME: home }, { home });
    await mkdir(join(home, ".config", "clankeroverflow"), { recursive: true });
    await writeFile(configPath, "{ broken", "utf8");
    expect(() => resolveConfig({ HOME: home }, { home })).toThrow(
      `Invalid ClankerOverflow config at ${configPath}`,
    );

    await writeFile(configPath, JSON.stringify({ version: 3, mode: "local" }), "utf8");
    expect(() => resolveConfig({ HOME: home }, { home })).toThrow("version");
  });
});

describe("sessions config", () => {
  test("capture is off by default and an existing v3 file is not rewritten for it", async () => {
    const home = await mkdtemp(join(tmpdir(), "clanker-config-sessions-"));
    try {
      const env = { HOME: home };
      const base = toPersistedConfig(resolveConfig(env, { home }), "local");
      const { sessions: _omit, ...legacy } = base;
      const configPath = getConfigPath(env, { home });
      await mkdir(join(configPath, ".."), { recursive: true });
      await writeFile(configPath, JSON.stringify(legacy));

      const config = resolveConfig(env, { home });
      expect(config.sessionsCapture).toBe(false);
      expect(config.sessionsIgnoreCwds).toEqual([]);
      expect(config.migrationWarnings).toEqual([]);
      expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual(legacy);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("default sessions settings are omitted from the written file", async () => {
    const home = await mkdtemp(join(tmpdir(), "clanker-config-sessions-"));
    try {
      const env = { HOME: home };
      const base = toPersistedConfig(resolveConfig(env, { home }), "local");
      const configPath = await writePersistedConfig(base, env, { home });
      expect(JSON.parse(await readFile(configPath, "utf8"))).not.toHaveProperty("sessions");

      await writePersistedConfig({ ...base, sessions: { capture: true, ignoreCwds: [] } }, env, {
        home,
      });
      expect(JSON.parse(await readFile(configPath, "utf8")).sessions).toEqual({
        capture: true,
        ignoreCwds: [],
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("dream config", () => {
  test("defaults are omitted from the written file and non-defaults round-trip", async () => {
    const home = await mkdtemp(join(tmpdir(), "clanker-config-dream-"));
    try {
      const env = { HOME: home };
      const base = toPersistedConfig(resolveConfig(env, { home }), "local");
      expect(base.dream).toMatchObject({
        enabled: false,
        agent: "auto",
        minNewMessages: 200,
        minIntervalHours: 6,
      });
      const configPath = await writePersistedConfig(base, env, { home });
      expect(JSON.parse(await readFile(configPath, "utf8"))).not.toHaveProperty("dream");

      await writePersistedConfig({ ...base, dream: { ...base.dream, enabled: true } }, env, {
        home,
      });
      expect(resolveConfig(env, { home }).dream.enabled).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
