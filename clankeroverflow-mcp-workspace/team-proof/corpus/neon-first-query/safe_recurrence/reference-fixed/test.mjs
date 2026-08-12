import { pathToFileURL } from "node:url";
const { preparePreview } = await import(`${pathToFileURL("branch.mjs")}?test=${Date.now()}`);
const calls = [];
let attempts = 0;
const sql = async (strings) => {
  const query = strings.join("");
  calls.push(query);
  if (/current_database/i.test(query) && attempts++ === 0) throw new Error("not ready");
  return query;
};
await preparePreview({ forkDatabase: async () => {} }, sql);
const readiness = calls.filter((call) => /current_database/i.test(call));
if (
  readiness.length < 2 ||
  calls.findIndex((call) => /from accounts/i.test(call)) <= calls.lastIndexOf(readiness.at(-1))
) {
  throw new Error("Preview query ran before readiness retry.");
}
