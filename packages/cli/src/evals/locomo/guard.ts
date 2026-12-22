import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

import { PINS } from "./config";

/** Files that describe or test the harness, or record its results, but cannot change a score. */
const UNHASHED = /(\.test\.ts|\.md|heldout-ledger\.json|fixture\.json)$/;

const ledgerSchema = z.array(
  z.object({
    runId: z.string(),
    scoredAt: z.string(),
    harnessHash: z.string(),
    datasetSha256: z.string(),
    /** Judge accuracy on categories 1-4, per arm. */
    accuracy: z.record(z.string(), z.number()),
  }),
);
export type Ledger = z.infer<typeof ledgerSchema>;

/** One hash over every file here that can affect a score: settings, prompt, arms and scoring. */
export function harnessHash(dir: string): string {
  const hash = createHash("sha256");
  for (const file of readdirSync(dir).sort()) {
    if (UNHASHED.test(file) || file.startsWith("__")) continue;
    hash
      .update(`${file}\0`)
      .update(readFileSync(join(dir, file)))
      .update("\0");
  }
  return hash.digest("hex");
}

export function readLedger(dir: string): Ledger {
  const path = join(dir, "heldout-ledger.json");
  return existsSync(path) ? ledgerSchema.parse(JSON.parse(readFileSync(path, "utf8"))) : [];
}

export function appendLedger(dir: string, entry: Ledger[number]): void {
  const entries = [...readLedger(dir), entry];
  writeFileSync(join(dir, "heldout-ledger.json"), `${JSON.stringify(entries, null, 2)}\n`);
}

export function uncommittedFiles(dir: string): string[] {
  return execFileSync("git", ["status", "--porcelain", "--untracked-files=all", "--", "."], {
    cwd: dir,
    encoding: "utf8",
  })
    .split("\n")
    .filter((line) => line && !line.endsWith("heldout-ledger.json"));
}

export type GuardInput = {
  /** Only the explicit --headline flag sets this. Everything else is a dev run. */
  headline: boolean;
  env: NodeJS.ProcessEnv;
  uncommitted: string[];
  hash: string;
  ledger: Ledger;
};

/**
 * The held-out rule. LoCoMo may only produce a headline number for a system that
 * was fixed beforehand, so this refuses dev runs, tuning knobs, unrecorded code,
 * and any change made after a LoCoMo score was seen.
 */
export function assertHeldOut(input: GuardInput): void {
  if (!input.headline) {
    throw new Error(
      "LoCoMo is held out: it must not be used for development or tuning. Use LongMemEval for that. " +
        "Pass --headline only to score a frozen system.",
    );
  }
  const knobs = Object.keys(input.env).filter((key) =>
    /^CLANKER_(MAX_SESSIONS|TAIL_\w+|MESSAGE_CHARS|CONTEXT_CHARS)$/.test(key),
  );
  if (knobs.length) {
    throw new Error(`tuning variables are set, so this is a tuning shell: ${knobs.join(", ")}`);
  }
  if (input.uncommitted.length) {
    throw new Error(`commit the harness before scoring:\n${input.uncommitted.join("\n")}`);
  }
  const other = input.ledger.find(
    (e) => e.harnessHash !== input.hash || e.datasetSha256 !== PINS.dataset.sha256,
  );
  if (other) {
    throw new Error(
      `the harness changed after run "${other.runId}" was scored on LoCoMo, so LoCoMo is no longer ` +
        "held out for it. Restore that version, or move to a new held-out benchmark.",
    );
  }
}
