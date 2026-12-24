/// <reference path="../env.d.ts" />

/**
 * Resolve server configuration in both Cloudflare Workers and the self-hosted
 * Node runtime. Node deployments always provide DATABASE_URL through the
 * process environment. Worker deployments continue to read typed bindings
 * from cloudflare:workers.
 */
async function resolveServerEnv(): Promise<Record<string, unknown>> {
  const processEnv = typeof process === "undefined" ? undefined : process.env;
  if (processEnv?.DATABASE_URL) return processEnv;

  try {
    const worker = await import("cloudflare:workers");
    return worker.env as Record<string, unknown>;
  } catch {
    return processEnv ?? {};
  }
}

export const env = await resolveServerEnv();
