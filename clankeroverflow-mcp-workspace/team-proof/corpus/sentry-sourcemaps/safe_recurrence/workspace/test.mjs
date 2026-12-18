import { pathToFileURL } from "node:url";
const { default: config } = await import(
  `${pathToFileURL("monitor.config.mjs")}?test=${Date.now()}`
);
if (!config.release || !config.sourcemaps?.assets || !config.sourcemaps.filesToDeleteAfterUpload)
  throw new Error("Release-aware map cleanup is missing.");
