import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ARM_IDS, ARMS, getArm } from "./arms.ts";
import type { ArmId } from "./arms.ts";
import { estimate, formatEstimate } from "./estimate.ts";
import { Repo } from "./git.ts";
import { writeTask } from "./harbor.ts";
import { mine } from "./mine.ts";
import type { Case, MineConfig } from "./types.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const USAGE = `codedrift <command>

  mine      mine cases from pinned git history   [--count 10] [--cases sample/cases.json]
  render    write Harbor tasks for one arm       --arm <id> --out <dir> [--cases ...]
  run       render, then PRINT the harbor command [--arm <id>] --model <id> [--samples 1]
  estimate  offline cost estimate per arm        [--cases ...] [--full 200] [--samples 1]

Arms: ${ARM_IDS.join(", ")}`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    count: { type: "string", default: "10" },
    cases: { type: "string", default: join(ROOT, "sample/cases.json") },
    cache: { type: "string", default: join(homedir(), ".cache/codedrift") },
    arm: { type: "string" },
    out: { type: "string" },
    model: { type: "string" },
    samples: { type: "string", default: "1" },
    full: { type: "string", default: "200" },
  },
});

const loadCases = (): Case[] => JSON.parse(readFileSync(values.cases, "utf8")) as Case[];

function required(name: "arm" | "out" | "model"): string {
  const value = values[name];
  if (!value) throw new Error(`--${name} is required\n\n${USAGE}`);
  return value;
}

function armId(value: string): ArmId {
  const id = ARM_IDS.find((a) => a === value);
  if (!id) throw new Error(`unknown arm "${value}"; expected one of ${ARM_IDS.join(", ")}`);
  return id;
}

function positive(name: "count" | "samples" | "full"): number {
  const n = Number(values[name]);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer`);
  return n;
}

switch (positionals[0]) {
  case "mine": {
    const config = JSON.parse(readFileSync(join(ROOT, "repos.json"), "utf8")) as MineConfig;
    const count = positive("count");
    const { cases, pool } = mine(config, (r) => Repo.open(r, values.cache), count);
    mkdirSync(dirname(values.cases), { recursive: true });
    writeFileSync(values.cases, `${JSON.stringify(cases, null, 2)}\n`);
    console.log(`${cases.length}/${count} cases -> ${values.cases}`);
    console.log("Distinct changed facts in the mining window:");
    console.table(pool);
    if (cases.length < count) process.exitCode = 1;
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
      console.log(
        `harbor run -p ${join(out, "tasks", arm)} -a claude-code -m ${model} -k ${positive("samples")} --job-name ${arm} -o ${join(out, "jobs")}`,
      );
    }
    break;
  }
  case "estimate": {
    const cases = loadCases();
    const [full, samples] = [positive("full"), positive("samples")];
    console.log(formatEstimate(estimate(cases), cases.length, full, samples));
    break;
  }
  default:
    console.log(USAGE);
    process.exitCode = 1;
}
