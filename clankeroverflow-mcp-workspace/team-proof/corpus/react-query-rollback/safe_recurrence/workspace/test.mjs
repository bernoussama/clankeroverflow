import { pathToFileURL } from "node:url";
const calls = [];
globalThis.queryCache = {
  get: () => ({ id: "item", deleted: false }),
  set: (...args) => calls.push(args),
  invalidate: (...args) => calls.push(args),
};
const { removeMutation } = await import(`${pathToFileURL("remove.js")}?test=${Date.now()}`);
const context = await removeMutation.onMutate("item");
await removeMutation.onError(new Error("failed"), "item", context);
if (!calls.some((args) => JSON.stringify(args).includes('"deleted":false')))
  throw new Error("Delete did not roll back.");
