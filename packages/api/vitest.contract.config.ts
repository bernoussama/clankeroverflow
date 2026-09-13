import { defineConfig } from "vitest/config";

/**
 * Contract tests run against the REAL database package (drizzle + pg) and a
 * live Postgres, so they bypass the root-level @clankeroverflow/db mock in
 * test-setup.ts. Only the cloudflare:workers shim is still needed for the
 * env module to load under Node.
 */
export default defineConfig({
  test: {
    include: ["src/**/*.contract.test.ts"],
    setupFiles: ["./contract-setup.ts"],
  },
});
