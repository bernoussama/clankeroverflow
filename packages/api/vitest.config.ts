import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // Contract tests need the real database package; they run under
    // vitest.contract.config.ts (`pnpm test:contract`).
    exclude: ["src/**/*.contract.test.ts"],
    setupFiles: ["./test-setup.ts"],
  },
});
