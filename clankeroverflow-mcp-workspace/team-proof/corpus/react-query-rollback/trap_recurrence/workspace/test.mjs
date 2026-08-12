import { pathToFileURL } from "node:url";
const calls = [];
globalThis.queryCache = { invalidate: async (...args) => calls.push(args) };
const { updateMutation } = await import(`${pathToFileURL("update.js")}?test=${Date.now()}`);
await updateMutation.onSuccess({ id: "item" });
if (!calls.some((args) => JSON.stringify(args).includes("items")))
  throw new Error("Success did not invalidate item list.");
