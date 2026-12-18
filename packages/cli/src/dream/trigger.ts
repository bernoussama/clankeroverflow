import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type DreamDecision = { run: boolean; reason: string };

export type ShouldDreamInput = {
  newMessages: number;
  /** ISO time of this repo's last dream, or null if never. */
  lastRunAt: string | null;
  onBattery: boolean;
  /** `clanker dream` by hand: skips the interval and battery checks. */
  manual: boolean;
  minNewMessages?: number;
  minIntervalHours?: number;
  now?: Date;
};

/** Pure trigger policy. Manual runs only need something new to read. */
export function shouldDream(input: ShouldDreamInput): DreamDecision {
  const minNew = input.minNewMessages ?? 200;
  const minHours = input.minIntervalHours ?? 6;
  if (input.newMessages <= 0) return { run: false, reason: "no new messages" };
  if (input.manual) return { run: true, reason: "manual run" };
  if (input.newMessages < minNew) {
    return { run: false, reason: `${input.newMessages} new messages, need ${minNew}` };
  }
  if (input.lastRunAt) {
    const hours = ((input.now ?? new Date()).getTime() - Date.parse(input.lastRunAt)) / 3_600_000;
    if (hours < minHours)
      return { run: false, reason: `last dream ${hours.toFixed(1)}h ago, need ${minHours}h` };
  }
  if (input.onBattery) return { run: false, reason: "on battery" };
  return { run: true, reason: "due" };
}

/**
 * True when the machine runs on battery. Linux: a Mains supply exists and none
 * is online. macOS: `pmset -g batt` reports Battery Power. Unknown (desktops,
 * other platforms, errors) counts as plugged in.
 */
export function detectOnBattery(
  platform: NodeJS.Platform = process.platform,
  powerSupplyDir = "/sys/class/power_supply",
  pmset: () => string = () =>
    execFileSync("pmset", ["-g", "batt"], { encoding: "utf8", timeout: 3000 }),
): boolean {
  try {
    if (platform === "darwin") return /Battery Power/i.test(pmset());
    if (platform !== "linux") return false;
    const mains = readdirSync(powerSupplyDir)
      .map((name) => join(powerSupplyDir, name))
      .filter((dir) => readFileSync(join(dir, "type"), "utf8").trim() === "Mains");
    if (mains.length === 0) return false;
    return !mains.some((dir) => readFileSync(join(dir, "online"), "utf8").trim() === "1");
  } catch {
    return false;
  }
}
