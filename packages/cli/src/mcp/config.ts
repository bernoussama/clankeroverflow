import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

export type ClankerMode = "remote" | "local";
export type BackendSource = "configured" | ClankerMode;

const httpUrl = z
  .string()
  .url()
  .refine((value) => ["http:", "https:"].includes(new URL(value).protocol), {
    message: "must use http or https",
  });

const sessionsSchema = z
  .object({
    /** Record Claude Code and Codex transcripts locally. Off until the user opts in. */
    capture: z.boolean().default(false),
    /** Sessions started at or under these directories are never recorded. */
    ignoreCwds: z.array(z.string().min(1)).default([]),
  })
  .strict();

const dreamSchema = z
  .object({
    /** Distill captured sessions into personal notes automatically. Off until the user opts in. */
    enabled: z.boolean().default(false),
    /** Which agent CLI runs the model. "auto" picks the first installed one. */
    agent: z.enum(["auto", "claude", "codex", "opencode"]).default("auto"),
    /** Model name for the agent CLI. Empty means a mid-size default per agent. */
    model: z.string().default(""),
    minNewMessages: z.number().int().positive().default(200),
    minIntervalHours: z.number().nonnegative().default(6),
  })
  .strict();

export type DreamSettings = z.infer<typeof dreamSchema>;

export const DEFAULT_DREAM_SETTINGS: DreamSettings = {
  enabled: false,
  agent: "auto",
  model: "",
  minNewMessages: 200,
  minIntervalHours: 6,
};

export const persistedConfigSchema = z
  .object({
    version: z.literal(3),
    mode: z.enum(["local", "remote"]),
    local: z
      .object({
        databasePath: z.string().min(1),
      })
      .strict(),
    remote: z
      .object({
        serverUrl: httpUrl,
        webUrl: httpUrl,
        workspaceUrl: httpUrl.default("https://clankeroverflow.com"),
        workspaceId: z.string().default(""),
        installationId: z.string().default(""),
      })
      .strict(),
    repositoryId: z.string().default(""),
    // Added without a version bump: absent means capture off, so existing v3
    // files parse unchanged and are never rewritten just for this field.
    sessions: sessionsSchema.default({ capture: false, ignoreCwds: [] }),
    // Same rule as `sessions`: absent means all defaults, and it is omitted from the file then.
    dream: dreamSchema.default(DEFAULT_DREAM_SETTINGS),
  })
  .strict();

export type PersistedConfig = z.infer<typeof persistedConfigSchema>;

/** One generation back: identical shape, recorded before the fix migration. */
const v2PersistedConfigSchema = persistedConfigSchema.extend({ version: z.literal(2) });

const legacyPersistedConfigSchema = z
  .object({
    version: z.literal(1),
    mode: z.enum(["local", "remote"]),
    local: z
      .object({
        databasePath: z.string().min(1),
        semantic: z.boolean(),
        modelId: z.string().min(1),
        modelPath: z.string().min(1),
        dimensions: z.number().int().positive(),
      })
      .strict(),
    remote: z
      .object({
        serverUrl: httpUrl,
        webUrl: httpUrl,
      })
      .strict(),
  })
  .strict();

export type ConfigPathOptions = {
  configPath?: string;
  home?: string;
  platform?: NodeJS.Platform;
};

export type ServerConfig = {
  mode: ClankerMode;
  configPath: string;
  hasPersistedConfig: boolean;
  localDbPath: string;
  migrationWarnings: string[];
  serverUrl: string;
  webUrl: string;
  workspaceUrl: string;
  workspaceId: string;
  installationId: string;
  installationCredential: string;
  repositoryId: string;
  apiKey: string;
  sessionsCapture: boolean;
  sessionsIgnoreCwds: string[];
  sessionsDbPath: string;
  dream: DreamSettings;
};

function defaultLocalDbPath(home: string) {
  return join(home, ".local", "share", "clankeroverflow", "solutions.sqlite");
}

function defaultLegacyModelPath(env: NodeJS.ProcessEnv, home: string) {
  const cacheRoot = env.XDG_CACHE_HOME || join(home, ".cache");
  return join(cacheRoot, "clankeroverflow", "models", "bge-small-en-v1.5-q8_0.gguf");
}

function expandHome(value: string, home: string) {
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  return value;
}

function normalizePath(value: string, home: string) {
  return resolve(expandHome(value, home));
}

export function getConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  options: ConfigPathOptions = {},
) {
  if (options.configPath) return resolve(options.configPath);
  const home = options.home ?? env.HOME ?? homedir();
  if (env.XDG_CONFIG_HOME) {
    return join(env.XDG_CONFIG_HOME, "clankeroverflow", "config.json");
  }

  const platform = options.platform ?? process.platform;
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "clankeroverflow", "config.json");
  }
  if (platform === "win32") {
    return join(env.APPDATA ?? join(home, "AppData", "Roaming"), "clankeroverflow", "config.json");
  }
  return join(home, ".config", "clankeroverflow", "config.json");
}

function formatConfigError(configPath: string, error: unknown) {
  if (error instanceof z.ZodError) {
    const detail = error.issues
      .map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`)
      .join("; ");
    return new Error(`Invalid ClankerOverflow config at ${configPath}: ${detail}`);
  }
  return new Error(
    `Invalid ClankerOverflow config at ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
  );
}

export function readPersistedConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: ConfigPathOptions = {},
): PersistedConfig | undefined {
  return readPersistedConfigDetailed(env, options).config;
}

function writeConfigSync(configPath: string, config: PersistedConfig) {
  const directory = dirname(configPath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporaryPath = join(directory, `.config.json.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporaryPath, configPath);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

function removeManagedLegacyModel(env: NodeJS.ProcessEnv, home: string) {
  const managedPath = resolve(defaultLegacyModelPath(env, home));
  const existed = existsSync(managedPath);
  rmSync(managedPath, { force: true });
  for (const directory of [dirname(managedPath), dirname(dirname(managedPath))]) {
    try {
      rmdirSync(directory);
    } catch {
      break;
    }
  }
  return existed;
}

function readPersistedConfigDetailed(
  env: NodeJS.ProcessEnv = process.env,
  options: ConfigPathOptions = {},
): { config?: PersistedConfig; warnings: string[] } {
  const configPath = getConfigPath(env, options);
  if (!existsSync(configPath)) return { warnings: [] };

  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    // Reject-newer: a config from a newer CLI generation must not be silently
    // downgraded or half-parsed.
    if (
      raw &&
      typeof raw === "object" &&
      "version" in raw &&
      typeof raw.version === "number" &&
      raw.version > 3
    ) {
      throw new Error(
        `Configuration version ${raw.version} was written by a newer ClankerOverflow release; upgrade the CLI before using this config.`,
      );
    }
    const current = persistedConfigSchema.safeParse(raw);
    if (!current.success) {
      // v2 configs carry the same shape; bump them to the fix-migration
      // generation.
      const v2 = v2PersistedConfigSchema.safeParse(raw);
      if (v2.success) {
        const config: PersistedConfig = { ...v2.data, version: 3 };
        writeConfigSync(configPath, config);
        return {
          config,
          warnings: [
            "Migrated ClankerOverflow configuration to v3 (solutions migrate into knowledge as fix entries).",
          ],
        };
      }
    }
    if (current.success) {
      const rawRemote = raw && typeof raw === "object" && "remote" in raw ? raw.remote : undefined;
      const needsDefaults =
        rawRemote &&
        typeof rawRemote === "object" &&
        (!Object.hasOwn(rawRemote, "workspaceUrl") ||
          !Object.hasOwn(rawRemote, "workspaceId") ||
          !Object.hasOwn(rawRemote, "installationId") ||
          !Object.hasOwn(raw, "repositoryId"));
      if (needsDefaults) {
        writeConfigSync(configPath, current.data);
        return {
          config: current.data,
          warnings: [
            "Migrated ClankerOverflow configuration with workspace and repository defaults.",
          ],
        };
      }
      return { config: current.data, warnings: [] };
    }

    const legacy = legacyPersistedConfigSchema.parse(raw);
    const home = options.home ?? env.HOME ?? homedir();
    const config: PersistedConfig = {
      version: 3,
      mode: legacy.mode,
      local: { databasePath: legacy.local.databasePath },
      remote: {
        ...legacy.remote,
        workspaceUrl: legacy.remote.webUrl,
        workspaceId: "",
        installationId: "",
      },
      repositoryId: "",
      sessions: { capture: false, ignoreCwds: [] },
      dream: DEFAULT_DREAM_SETTINGS,
    };
    const legacyModelPath = normalizePath(legacy.local.modelPath, home);
    const managedModelPath = resolve(defaultLegacyModelPath(env, home));
    const removedManagedModel = removeManagedLegacyModel(env, home);
    writeConfigSync(configPath, config);
    const warnings = ["Migrated ClankerOverflow configuration from v1 to keyword-only v2."];
    if (removedManagedModel) {
      warnings.push(`Deleted the managed v1 embedding model at ${managedModelPath}.`);
    }
    if (legacyModelPath !== managedModelPath && existsSync(legacyModelPath)) {
      warnings.push(`Preserved custom legacy embedding model at ${legacyModelPath}.`);
    }
    return { config, warnings };
  } catch (error) {
    throw formatConfigError(configPath, error);
  }
}

export function resolveConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: ConfigPathOptions = {},
): ServerConfig {
  const home = options.home ?? env.HOME ?? homedir();
  const configPath = getConfigPath(env, options);
  const persistedResult = readPersistedConfigDetailed(env, options);
  const persisted = persistedResult.config;
  const mode = persisted?.mode ?? (env.CLANKER_MODE === "local" ? "local" : "remote");

  const persistedLocal = persisted?.local;
  const persistedRemote = persisted?.remote;
  const localDbPath = normalizePath(
    env.CLANKER_LOCAL_DB || persistedLocal?.databasePath || defaultLocalDbPath(home),
    home,
  );
  const legacyEnvNames = [
    "CLANKER_LOCAL_SEMANTIC",
    "CLANKER_LOCAL_MODEL_ID",
    "CLANKER_LOCAL_MODEL_PATH",
    "CLANKER_LOCAL_MODEL_DIMENSIONS",
  ].filter((name) => env[name] !== undefined);

  return {
    mode,
    configPath,
    hasPersistedConfig: Boolean(persisted),
    localDbPath,
    migrationWarnings: [
      ...persistedResult.warnings,
      ...(legacyEnvNames.length
        ? [`Ignored removed v1 environment settings: ${legacyEnvNames.join(", ")}.`]
        : []),
    ],
    serverUrl:
      env.CLANKER_SERVER_URL || persistedRemote?.serverUrl || "https://api.clankeroverflow.com",
    webUrl: env.CLANKER_WEB_URL || persistedRemote?.webUrl || "https://clankeroverflow.com",
    workspaceUrl:
      env.CLANKER_WORKSPACE_URL ||
      persistedRemote?.workspaceUrl ||
      env.CLANKER_WEB_URL ||
      persistedRemote?.webUrl ||
      "https://clankeroverflow.com",
    workspaceId: env.CLANKER_WORKSPACE_ID || persistedRemote?.workspaceId || "",
    installationId: env.CLANKER_INSTALLATION_ID || persistedRemote?.installationId || "",
    installationCredential: env.CLANKER_INSTALLATION_CREDENTIAL || "",
    repositoryId: env.CLANKER_REPOSITORY_ID || persisted?.repositoryId || "",
    apiKey: env.CLANKER_API_KEY || "",
    sessionsCapture: persisted?.sessions.capture ?? false,
    sessionsIgnoreCwds: (persisted?.sessions.ignoreCwds ?? []).map((dir) =>
      normalizePath(dir, home),
    ),
    // sessions.db sits next to the solutions DB so both follow CLANKER_LOCAL_DB.
    sessionsDbPath: join(dirname(localDbPath), "sessions.db"),
    dream: persisted?.dream ?? DEFAULT_DREAM_SETTINGS,
  };
}

export function toPersistedConfig(
  config: ServerConfig,
  mode: ClankerMode = config.mode,
): PersistedConfig {
  return {
    version: 3,
    mode,
    local: {
      databasePath: config.localDbPath,
    },
    remote: {
      serverUrl: config.serverUrl,
      webUrl: config.webUrl,
      workspaceUrl: config.workspaceUrl,
      workspaceId: config.workspaceId,
      installationId: config.installationId,
    },
    repositoryId: config.repositoryId,
    sessions: { capture: config.sessionsCapture, ignoreCwds: config.sessionsIgnoreCwds },
    dream: config.dream,
  };
}

function isDefaultDream(dream: DreamSettings) {
  return (Object.keys(DEFAULT_DREAM_SETTINGS) as Array<keyof DreamSettings>).every(
    (key) => dream[key] === DEFAULT_DREAM_SETTINGS[key],
  );
}

export async function writePersistedConfig(
  value: PersistedConfig,
  env: NodeJS.ProcessEnv = process.env,
  options: ConfigPathOptions = {},
) {
  const configPath = getConfigPath(env, options);
  let config: PersistedConfig;
  try {
    config = persistedConfigSchema.parse(value);
  } catch (error) {
    throw formatConfigError(configPath, error);
  }

  const directory = dirname(configPath);
  const temporaryPath = join(directory, `.config.json.${process.pid}.${Date.now()}.tmp`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    // Older CLIs reject the unknown `sessions`/`dream` keys, so omit each while it is the default.
    const { sessions, dream, ...rest } = config;
    const serialized: Record<string, unknown> = { ...rest };
    if (sessions.capture || sessions.ignoreCwds.length > 0) serialized.sessions = sessions;
    if (!isDefaultDream(dream)) serialized.dream = dream;
    await writeFile(temporaryPath, `${JSON.stringify(serialized, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(temporaryPath, configPath);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
  return configPath;
}

export function modeForSource(config: ServerConfig, source: BackendSource): ClankerMode {
  return source === "configured" ? config.mode : source;
}
