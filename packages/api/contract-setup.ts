import { vi } from "vitest";

// @clankeroverflow/env imports `cloudflare:workers`, which does not exist
// under plain Node; the real database package needs that env module.
vi.mock("cloudflare:workers", () => ({
  env: {
    CORS_ORIGIN: "http://localhost:3001",
    DATABASE_URL:
      process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/clankeroverflow",
    BETTER_AUTH_SECRET: "test_secret",
    BETTER_AUTH_URL: "http://localhost:3000",
    GITHUB_CLIENT_ID: "test-github-client-id",
    GITHUB_CLIENT_SECRET: "test-github-client-secret",
  },
}));
