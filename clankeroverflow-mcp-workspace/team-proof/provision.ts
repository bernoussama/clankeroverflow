import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { getDb, schema } from "../../packages/db/src/index.js";

export type BenchmarkWorkerCredential = {
  workerId: string;
  installationId: string;
  apiKey: string;
};

export type BenchmarkCredentials = {
  benchmarkId: string;
  workspaceId: string;
  expiresAt: string;
  workers: BenchmarkWorkerCredential[];
  repetitions: Record<string, { workspaceId: string; workers: BenchmarkWorkerCredential[] }>;
};

export type PublicBenchmarkCredentials = Omit<BenchmarkCredentials, "workers" | "repetitions"> & {
  workers: Array<Omit<BenchmarkWorkerCredential, "apiKey">>;
  repetitions: Record<
    string,
    { workspaceId: string; workers: Array<Omit<BenchmarkWorkerCredential, "apiKey">> }
  >;
};

type ProvisionOptions = {
  benchmarkId: string;
  outputPath: string;
  workerCount: number;
  ttlHours: number;
  repetitions: number[];
};

function stableSuffix(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/** Match Better Auth's default API-key hasher so raw keys are not stored. */
export function hashApiKey(value: string) {
  return createHash("sha256").update(value).digest("base64url");
}

export function createBenchmarkCredentials(
  benchmarkId: string,
  workerCount: number,
  ttlHours: number,
  now = new Date(),
  repetitionNumbers = [1, 2, 3],
): BenchmarkCredentials {
  if (!benchmarkId.trim()) throw new Error("benchmarkId must not be empty");
  if (!Number.isInteger(workerCount) || workerCount < 2 || workerCount > 32) {
    throw new Error("workerCount must be an integer between 2 and 32");
  }
  if (!Number.isFinite(ttlHours) || ttlHours <= 0 || ttlHours > 168) {
    throw new Error("ttlHours must be between 0 and 168");
  }
  if (
    repetitionNumbers.length === 0 ||
    !repetitionNumbers.includes(1) ||
    repetitionNumbers.some((value) => !Number.isSafeInteger(value) || value < 1) ||
    new Set(repetitionNumbers).size !== repetitionNumbers.length
  ) {
    throw new Error("repetitions must be a list of unique positive integers");
  }

  const suffix = stableSuffix(benchmarkId);
  const expiresAt = new Date(now.getTime() + ttlHours * 60 * 60 * 1_000).toISOString();
  const repetitions = Object.fromEntries(
    repetitionNumbers.map((repetition) => {
      const workers = Array.from({ length: workerCount }, (_, index) => {
        const workerId = `worker-${index + 1}`;
        return {
          workerId,
          installationId: `bench-key-${suffix}-r${repetition}-${index + 1}`,
          apiKey: `clk_bench_${randomBytes(32).toString("base64url")}`,
        };
      });
      return [String(repetition), { workspaceId: `bench-ws-${suffix}-r${repetition}`, workers }];
    }),
  );
  const first = repetitions["1"]!;
  return {
    benchmarkId,
    workspaceId: first.workspaceId,
    expiresAt,
    workers: first.workers,
    repetitions,
  };
}

export function publicCredentials(credentials: BenchmarkCredentials): PublicBenchmarkCredentials {
  return {
    benchmarkId: credentials.benchmarkId,
    workspaceId: credentials.workspaceId,
    expiresAt: credentials.expiresAt,
    workers: credentials.workers.map(({ workerId, installationId }) => ({
      workerId,
      installationId,
    })),
    repetitions: Object.fromEntries(
      Object.entries(credentials.repetitions).map(([repetition, value]) => [
        repetition,
        {
          workspaceId: value.workspaceId,
          workers: value.workers.map(({ workerId, installationId }) => ({
            workerId,
            installationId,
          })),
        },
      ]),
    ),
  };
}

export async function provisionBenchmarkWorkspace(options: ProvisionOptions) {
  const credentials = createBenchmarkCredentials(
    options.benchmarkId,
    options.workerCount,
    options.ttlHours,
    new Date(),
    options.repetitions,
  );
  const suffix = stableSuffix(options.benchmarkId);
  const userId = `bench-user-${suffix}`;
  const db = getDb();

  await db
    .insert(schema.user)
    .values({
      id: userId,
      name: `Benchmark ${suffix}`,
      email: `benchmark+${suffix}@invalid.example`,
      emailVerified: true,
    })
    .onConflictDoNothing();
  await db.insert(schema.workspace).values(
    Object.entries(credentials.repetitions).map(([repetition, value]) => ({
      id: value.workspaceId,
      slug: value.workspaceId,
      name: `Benchmark ${options.benchmarkId} repetition ${repetition}`,
    })),
  );
  await db.insert(schema.workspaceMember).values(
    Object.values(credentials.repetitions).map((value) => ({
      workspaceId: value.workspaceId,
      userId,
      role: "owner" as const,
    })),
  );
  await db.insert(schema.apikey).values(
    Object.entries(credentials.repetitions).flatMap(([repetition, value]) =>
      value.workers.map((worker) => ({
        id: worker.installationId,
        configId: "default",
        workspaceId: value.workspaceId,
        start: worker.apiKey.slice(0, 8),
        prefix: "clk_",
        key: hashApiKey(worker.apiKey),
        referenceId: userId,
        enabled: true,
        rateLimitEnabled: false,
        expiresAt: new Date(credentials.expiresAt),
        name: `${options.benchmarkId}:r${repetition}:${worker.workerId}`,
      })),
    ),
  );

  const outputPath = resolve(options.outputPath);
  mkdirSync(dirname(outputPath), { recursive: true, mode: 0o700 });
  writeFileSync(outputPath, `${JSON.stringify(credentials, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return { outputPath, credentials: publicCredentials(credentials) };
}

function optionValue(args: readonly string[], name: string) {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
}

function parseRepetitions(value: string) {
  const repetitions = value.split(",").map((item) => Number(item.trim()));
  if (
    repetitions.length === 0 ||
    !repetitions.includes(1) ||
    repetitions.some((item) => !Number.isSafeInteger(item) || item < 1) ||
    new Set(repetitions).size !== repetitions.length
  ) {
    throw new Error("--repetitions must be a comma-separated list of unique positive integers");
  }
  return repetitions;
}

export function parseProvisionOptions(args: readonly string[]): ProvisionOptions {
  const benchmarkId = optionValue(args, "--benchmark-id");
  const outputPath = optionValue(args, "--output");
  if (!benchmarkId || !outputPath) {
    throw new Error("--benchmark-id and --output are required");
  }
  return {
    benchmarkId,
    outputPath,
    workerCount: Number(optionValue(args, "--workers") ?? "8"),
    ttlHours: Number(optionValue(args, "--ttl-hours") ?? "24"),
    repetitions: parseRepetitions(optionValue(args, "--repetitions") ?? "1,2,3"),
  };
}

async function main() {
  const result = await provisionBenchmarkWorkspace(parseProvisionOptions(process.argv.slice(2)));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

const entryPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entryPath === import.meta.url) {
  main().then(
    () => process.exit(0),
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}

export const provisionModulePath = fileURLToPath(import.meta.url);
