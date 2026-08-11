/**
 * Hook installation logic — generates harness-native hook configurations
 * and merges them into the appropriate config files.
 *
 * Supports four harness formats:
 *   - claude  (Claude Code): ~/.claude/settings.json  (hooks object keyed by event)
 *   - codex   (Codex CLI):    ~/.codex/hooks.json      (official nested hook groups)
 *   - cursor  (Cursor):       ~/.cursor/hooks.json     ({ version, hooks } with flat entries)
 *   - json    (raw):          prints the plugin hooks/hooks.json directly
 */

import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { homedir } from "node:os";

export type HookInstallOptions = {
  postToolUseScript: string;
  sessionStartScript: string;
  /** Override the executable used by generated sidecar commands in tests or wrappers. */
  hookEventCommand?: string;
  dryRun?: boolean;
  home?: string;
};

export type HookInstallResult = {
  harness: string;
  status: "configured" | "skipped" | "failed";
  detail: string;
};

function sidecarCommand(
  opts: HookInstallOptions,
  adapter: "codex" | "claude" | "pi" | "cursor",
  event: string,
) {
  return `${opts.hookEventCommand ?? "clanker hook-event"} --adapter ${adapter} --event ${event}`;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

// ── Config generation per harness ────────────────────────────────────────────

/**
 * Generate a Claude/ZCode-native hooks config object.
 * Used by: Claude Code, ZCode (both consume the same schema).
 * Also the format stored in the plugin's hooks/hooks.json.
 */
export function generateClaudeHooks(opts: HookInstallOptions): Record<string, unknown> {
  return {
    hooks: {
      SessionStart: [
        {
          matcher: "startup|clear|compact",
          hooks: [
            {
              type: "command",
              command: sidecarCommand(opts, "claude", "SessionStart"),
              timeout: 5,
            },
          ],
        },
      ],
      PostToolUse: [
        {
          matcher: ".*",
          hooks: [
            {
              type: "command",
              command: sidecarCommand(opts, "claude", "PostToolUse"),
              timeout: 5,
            },
          ],
        },
      ],
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: "command",
              command: sidecarCommand(opts, "claude", "UserPromptSubmit"),
              timeout: 5,
            },
          ],
        },
      ],
      Stop: [
        {
          hooks: [
            {
              type: "command",
              command: sidecarCommand(opts, "claude", "Stop"),
              timeout: 5,
            },
          ],
        },
      ],
      PreToolUse: [
        {
          matcher: ".*",
          hooks: [
            {
              type: "command",
              command: sidecarCommand(opts, "claude", "PreToolUse"),
              timeout: 5,
            },
          ],
        },
      ],
      SessionEnd: [
        {
          hooks: [
            {
              type: "command",
              command: sidecarCommand(opts, "claude", "SessionEnd"),
              timeout: 3,
            },
          ],
        },
      ],
    },
  };
}

/** Generate a Codex-native hooks.json object with nested command handlers. */
export function generateCodexHooks(opts: HookInstallOptions): Record<string, unknown> {
  return {
    hooks: Object.fromEntries(
      [
        ["PostToolUse", 5],
        ["PreToolUse", 5],
        ["UserPromptSubmit", 5],
        ["Stop", 5],
        ["SessionStart", 5],
        ["SessionEnd", 3],
      ].map(([event, timeout]) => [
        event,
        [
          {
            hooks: [
              {
                type: "command",
                command: sidecarCommand(opts, "codex", String(event)),
                timeout,
              },
            ],
          },
        ],
      ]),
    ),
  };
}

/**
 * Generate a Cursor-native hooks config.
 * Cursor format: { version: 1, hooks: { postToolUse: [{command, matcher}], beforeSubmitPrompt: [{command}] } }
 */
export function generateCursorHooks(opts: HookInstallOptions): Record<string, unknown> {
  return {
    version: 1,
    hooks: {
      postToolUse: [
        {
          command: sidecarCommand(opts, "cursor", "PostToolUse"),
        },
      ],
      beforeSubmitPrompt: [
        {
          command: sidecarCommand(opts, "cursor", "UserPromptSubmit"),
        },
      ],
      preToolUse: [
        {
          command: sidecarCommand(opts, "cursor", "PreToolUse"),
        },
      ],
      stop: [
        {
          command: sidecarCommand(opts, "cursor", "Stop"),
        },
      ],
      sessionStart: [
        {
          command: sidecarCommand(opts, "cursor", "SessionStart"),
        },
      ],
      sessionEnd: [
        {
          command: sidecarCommand(opts, "cursor", "SessionEnd"),
        },
      ],
    },
  };
}

/**
 * Generate the raw plugin hooks.json (the format shipped in the npm package).
 */
export function generatePluginHooks(_opts: HookInstallOptions): Record<string, unknown> {
  const pluginCommand = (event: string) =>
    `node \"\${CLAUDE_PLUGIN_ROOT}/dist/index.mjs\" hook-event --adapter claude --event ${event}`;
  return {
    hooks: {
      SessionStart: [
        {
          matcher: "startup|clear|compact",
          hooks: [
            {
              type: "command",
              command: pluginCommand("SessionStart"),
              timeout: 5,
            },
          ],
        },
      ],
      PostToolUse: [
        {
          matcher: ".*",
          hooks: [
            {
              type: "command",
              command: pluginCommand("PostToolUse"),
              timeout: 5,
            },
          ],
        },
      ],
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: "command",
              command: pluginCommand("UserPromptSubmit"),
              timeout: 5,
            },
          ],
        },
      ],
      Stop: [
        {
          hooks: [
            {
              type: "command",
              command: pluginCommand("Stop"),
              timeout: 5,
            },
          ],
        },
      ],
      PreToolUse: [
        {
          matcher: ".*",
          hooks: [
            {
              type: "command",
              command: pluginCommand("PreToolUse"),
              timeout: 5,
            },
          ],
        },
      ],
      SessionEnd: [
        {
          hooks: [
            {
              type: "command",
              command: pluginCommand("SessionEnd"),
              timeout: 3,
            },
          ],
        },
      ],
    },
  };
}

/**
 * Generate hook config for a given harness format.
 */
export function generateHookConfig(
  harness: string,
  opts: HookInstallOptions,
): Record<string, unknown> {
  switch (harness) {
    case "claude":
      return generateClaudeHooks(opts);
    case "codex":
      return generateCodexHooks(opts);
    case "cursor":
      return generateCursorHooks(opts);
    case "json":
      return generatePluginHooks(opts);
    default:
      throw new Error(`Unknown harness "${harness}". Use: claude, codex, cursor, or json.`);
  }
}

// ── Installation per harness ─────────────────────────────────────────────────

async function readJsonObject(filePath: string): Promise<Record<string, any>> {
  if (!(await pathExists(filePath))) return {};
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, any>;
  } catch {
    throw new Error(`Refusing to overwrite invalid JSON in ${filePath}`);
  }
}

async function writeJsonObject(
  filePath: string,
  value: Record<string, any>,
  dryRun: boolean,
): Promise<void> {
  if (dryRun) return;
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(value, null, 2) + "\n", "utf8");
}

/**
 * Mark all leaf hook-command entries with `_clankeroverflow: true` so we can
 * identify and replace them on re-install without clobbering user hooks.
 * Only marks objects that contain a `command` field (the actual hook entries),
 * not the event-grouping objects or the top-level `hooks` wrapper.
 */
export function markOwn(hooksConfig: Record<string, unknown>): Record<string, unknown> {
  const marked = JSON.parse(JSON.stringify(hooksConfig));
  function walk(obj: any) {
    if (Array.isArray(obj)) {
      for (const item of obj) walk(item);
    } else if (obj && typeof obj === "object") {
      // Only mark leaf-level hook command objects. Gate on `command` (not
      // `type`): Cursor hooks use {command, matcher} without a `type` field,
      // while Claude/Codex/ZCode use {type: "command", command}.
      if ("command" in obj) {
        obj._clankeroverflow = true;
      }
      for (const v of Object.values(obj)) walk(v);
    }
  }
  walk(marked.hooks ?? marked);
  return marked;
}

/**
 * Remove previously-installed clankeroverflow hook entries from a hooks object.
 *
 * Strategy: recursively walk the structure. Hook command objects (leaf-level
 * `{type, command}` objects) that have `_clankeroverflow: true` are removed
 * entirely (return null). Event entries (`{matcher, hooks: [...]}`) are removed
 * if all their hook commands were ours. The marker field is stripped from
 * any object that survives.
 */
export function removeOwn(hooksObj: any): any {
  // Leaf-level hook command marked as ours → remove it.
  if (
    hooksObj &&
    typeof hooksObj === "object" &&
    !Array.isArray(hooksObj) &&
    hooksObj._clankeroverflow === true &&
    "command" in hooksObj
  ) {
    return null;
  }
  if (Array.isArray(hooksObj)) {
    return hooksObj.map((item) => removeOwn(item)).filter((item) => item !== null);
  }
  if (hooksObj && typeof hooksObj === "object") {
    // Strip the marker field; it's not needed in output.
    const { _clankeroverflow: _ignored, ...rest } = hooksObj;
    const result: Record<string, any> = {};
    for (const [key, value] of Object.entries(rest)) {
      result[key] = removeOwn(value);
    }
    // If this is an event entry ({matcher, hooks: [...]}), remove it entirely
    // when all its hook commands were ours (the hooks array is now empty).
    if ("hooks" in result && Array.isArray(result.hooks) && result.hooks.length === 0) {
      return null;
    }
    return result;
  }
  return hooksObj;
}

/**
 * Merge our hooks into an existing Claude/ZCode settings.json hooks object.
 */
function mergeClaudeHooks(
  existing: Record<string, any>,
  own: Record<string, any>,
): Record<string, any> {
  const existingHooks = removeOwn(existing.hooks ?? {});
  const ownHooks = (own.hooks ?? {}) as Record<string, any[]>;
  const merged: Record<string, any[]> = { ...existingHooks };
  for (const [event, entries] of Object.entries(ownHooks)) {
    // Skip non-array values (e.g. marker fields like _clankeroverflow).
    if (!Array.isArray(entries)) continue;
    merged[event] = [...(merged[event] ?? []), ...entries];
  }
  return { ...existing, hooks: merged };
}

/**
 * Merge our hooks into a Cursor hooks.json.
 * Cursor format: { version: 1, hooks: { postToolUse: [...], beforeSubmitPrompt: [...] } }
 */
export function mergeCursorHooks(
  existing: Record<string, any>,
  own: Record<string, any>,
): Record<string, any> {
  const existingHooks = removeOwn(existing.hooks ?? {});
  const ownHooks = (own.hooks ?? {}) as Record<string, any[]>;
  const merged: Record<string, any[]> = { ...existingHooks };
  for (const [event, entries] of Object.entries(ownHooks)) {
    if (!Array.isArray(entries)) continue;
    merged[event] = [...(merged[event] ?? []), ...entries];
  }
  return { version: 1, ...existing, hooks: merged };
}

/**
 * Install hooks for a given harness by merging into its config file.
 */
export async function installHooks(
  harness: string,
  opts: HookInstallOptions,
): Promise<HookInstallResult[]> {
  const home = opts.home ?? homedir();
  const dryRun = Boolean(opts.dryRun);
  const results: HookInstallResult[] = [];

  switch (harness) {
    case "claude": {
      const configPath = path.join(home, ".claude", "settings.json");
      const own = markOwn(generateClaudeHooks(opts));
      try {
        const existing = await readJsonObject(configPath);
        const merged = mergeClaudeHooks(existing, own);
        await writeJsonObject(configPath, merged, dryRun);
        results.push({
          harness: "claude",
          status: "configured",
          detail: `${dryRun ? "would merge" : "merged"} hooks into ${configPath}`,
        });
      } catch (error) {
        results.push({
          harness: "claude",
          status: "failed",
          detail: String((error as Error).message),
        });
      }
      // ZCode uses the same schema and is auto-detected by its plugin marketplace.
      // The hooks/hooks.json in the package handles ZCode plugin delivery.
      break;
    }
    case "codex": {
      const configPath = path.join(home, ".codex", "hooks.json");
      const own = markOwn(generateCodexHooks(opts));
      try {
        const existing = await readJsonObject(configPath);
        const merged = mergeClaudeHooks(existing, own);
        await writeJsonObject(configPath, merged, dryRun);
        results.push({
          harness: "codex",
          status: "configured",
          detail: `${dryRun ? "would merge" : "merged"} documented hooks into ${configPath}; review and trust them with /hooks`,
        });
      } catch (error) {
        results.push({
          harness: "codex",
          status: "failed",
          detail: String((error as Error).message),
        });
      }
      break;
    }
    case "cursor": {
      const configPath = path.join(home, ".cursor", "hooks.json");
      const own = markOwn(generateCursorHooks(opts));
      try {
        const existing = await readJsonObject(configPath);
        const merged = mergeCursorHooks(existing, own);
        await writeJsonObject(configPath, merged, dryRun);
        results.push({
          harness: "cursor",
          status: "configured",
          detail: `${dryRun ? "would merge" : "merged"} hooks into ${configPath}`,
        });
      } catch (error) {
        results.push({
          harness: "cursor",
          status: "failed",
          detail: String((error as Error).message),
        });
      }
      break;
    }
    case "json":
      results.push({
        harness: "json",
        status: "skipped",
        detail: "Use 'claude', 'codex', or 'cursor' with --install to write to a config file",
      });
      break;
    default:
      results.push({
        harness,
        status: "failed",
        detail: `Unknown harness. Use: claude, codex, cursor, or json.`,
      });
  }

  return results;
}
