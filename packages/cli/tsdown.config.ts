import { defineConfig } from "tsdown";

export default defineConfig({
  entry: [
    "./src/index.ts",
    "./src/setup.ts",
    "./src/plugin/install.ts",
    "./src/plugin/generate-plugin-json.ts",
  ],
  format: ["esm"],
  clean: true,
  // memory-core is a private workspace package that ships raw TS; inline it.
  deps: { alwaysBundle: [/^@clankeroverflow\/memory-core/] },
  outDir: "dist",
});
