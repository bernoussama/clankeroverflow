import { pathToFileURL } from "node:url";
const { verifyEdgeWebhook } = await import(
  `${pathToFileURL("edge-webhook.mjs")}?test=${Date.now()}`
);
let call;
const stripe = {
  webhooks: {
    constructEventAsync: async (...args) => {
      call = args;
      return "event";
    },
  },
};
const request = {
  arrayBuffer: async () => new Uint8Array([1, 2]),
  headers: { get: () => "signature" },
};
if ((await verifyEdgeWebhook(stripe, request, "secret")) !== "event" || !call)
  throw new Error("Edge webhook did not use async verification.");
