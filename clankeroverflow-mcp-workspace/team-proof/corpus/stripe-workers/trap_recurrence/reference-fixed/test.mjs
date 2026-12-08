import { pathToFileURL } from "node:url";
const { verifyAdapterWebhook } = await import(
  `${pathToFileURL("adapter-webhook.mjs")}?test=${Date.now()}`
);
const stripe = { webhooks: { constructEventAsync: async () => "event" } };
const request = {
  rawBody: new Uint8Array([1]),
  text: async () => {
    throw new Error("body already consumed");
  },
  headers: { get: () => "signature" },
};
if ((await verifyAdapterWebhook(stripe, request, "secret")) !== "event")
  throw new Error("Adapter webhook failed.");
