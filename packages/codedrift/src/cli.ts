import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ARM_IDS, ARMS, getArm } from "./arms.ts";
import type { ArmId } from "./arms.ts";
import { loadScan, saveScan, scanAll } from "./cache.ts";
import { estimate, formatEstimate } from "./estimate.ts";
import { Repo } from "./git.ts";
import { writeTask } from "./harbor.ts";
import { mine, sha256 } from "./mine.ts";
import { formatPolicies } from "./policies.ts";
import type { Case, MineConfig } from "./types.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FULL = join(ROOT, "runs/cases.json");
const SAMPLE = join(ROOT, "sample/cases.json");
const SAMPLE_SIZE = 12;
const USAGE = `codedrift <command>

  mine      mine the full set and its sample     [--count 960] [--out runs/cases.json]
  render    write Harbor tasks for one arm       --arm <id> --out <dir> [--cases sample/cases.json]
  run       render, then PRINT the harbor command [--arm <id>] --model <id> [--samples 1]
  policies  score fixed rules, no model          [--cases ...]
  estimate  offline cost estimate per arm        [--cases ...] [--pilot 48] [--samples 1]

Arms: ${ARM_IDS.join(", ")}`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    count: { type: "string", default: "960" },
    cases: { type: "string", default: SAMPLE },
    cache: { type: "string", default: join(homedir(), ".cache/codedrift") },
    repo: { type: "string" },
    arm: { type: "string" },
    out: { type: "string" },
    model: { type: "string" },
    samples: { type: "string", default: "1" },
    pilot: { type: "string", default: "48" },
  },
});

const loadCases = (): Case[] => JSON.parse(readFileSync(values.cases, "utf8")) as Case[];
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

function required(name: "arm" | "out" | "model" | "repo"): string {
  const value = values[name];
  if (!value) throw new Error(`--${name} is required\n\n${USAGE}`);
  return value;
}

function armId(value: string): ArmId {
  const id = ARM_IDS.find((a) => a === value);
  if (!id) throw new Error(`unknown arm "${value}"; expected one of ${ARM_IDS.join(", ")}`);
  return id;
}

function positive(name: "count" | "samples" | "pilot"): number {
  const n = Number(values[name]);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer`);
  return n;
}

const tally = (cases: Case[], key: (c: Case) => string): Record<string, number> =>
  Object.fromEntries(
    [...Map.groupBy(cases, key)].map(([k, group]) => [k, group.length] as const).toSorted(),
  );

switch (positionals[0]) {
  case "mine": {
    const config = JSON.parse(readFileSync(join(ROOT, "repos.json"), "utf8")) as MineConfig;
    const count = positive("count");
    await scanAll(config, values.cache);
    const sources = {
      scan: (r: MineConfig["repos"][number]) => loadScan(r, config.window, values.cache),
      open: (r: MineConfig["repos"][number]) => Repo.open(r, values.cache, config.window),
    };
    const { cases, pool } = mine(config, sources, count);
    const out = resolve(values.out ?? FULL);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, json(cases));
    // The full set holds the gold, so git gets a sample and a fingerprint instead.
    writeFileSync(SAMPLE, json(cases.slice(0, SAMPLE_SIZE)));
    writeFileSync(
      join(ROOT, "sample/manifest.json"),
      json({
        cases: cases.length,
        sha256: sha256(json(cases)),
        kinds: tally(cases, (c) => c.kind),
        situations: tally(cases, (c) => `${c.mode}/${c.scenario}`),
        forms: tally(cases, (c) => c.notes[0]!.topic.split("|")[0]!),
        repos: tally(cases, (c) => c.repo),
      }),
    );
    console.log(`${cases.length}/${count} cases -> ${out}`);
    console.log("Usable changed facts in the mining window:");
    console.table(pool);
    break;
  }
  case "scan": {
    // One repo in its own process; `mine` starts these.
    const config = JSON.parse(readFileSync(join(ROOT, "repos.json"), "utf8")) as MineConfig;
    const repo = config.repos.find((r) => r.name === required("repo"));
    if (!repo) throw new Error(`${values.repo} is not in repos.json`);
    await saveScan(repo, config.window, values.cache);
    break;
  }
  case "render": {
    const [arm, out] = [armId(required("arm")), resolve(required("out"))];
    for (const c of loadCases()) console.log(writeTask(c, arm, out));
    break;
  }
  case "run": {
    // Deliberately stops at printing. Starting a run spends money and is a human's call.
    const model = required("model");
    const arms = values.arm ? [armId(values.arm)] : ARM_IDS;
    const out = resolve(values.out ?? join(ROOT, "runs"));
    const cases = loadCases();
    for (const arm of arms) {
      if (!getArm(arm).deliver) {
        console.log(`# ${arm}: skipped, not wired up yet (${ARMS[arm].summary})`);
        continue;
      }
      for (const c of cases) writeTask(c, arm, join(out, "tasks", arm));
      // Web search runs on the provider's side, where the task's network rules do not reach.
      console.log(
        `harbor run -p ${join(out, "tasks", arm)} -a claude-code --ak disable_web_search=true -m ${model} -k ${positive("samples")} --job-name ${arm} -o ${join(out, "jobs")}`,
      );
    }
    break;
  }
  case "policies":
    console.log(formatPolicies(loadCases()));
    break;
  case "estimate": {
    const cases = loadCases();
    const [pilot, samples] = [positive("pilot"), positive("samples")];
    console.log(formatEstimate(estimate(cases), pilot, cases.length, samples));
    break;
  }
  default:
    console.log(USAGE);
    process.exitCode = 1;
}
