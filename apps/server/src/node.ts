import { serve } from "@hono/node-server";

import { app } from "./index";

function parsePort(value: string | undefined) {
  const port = Number(value ?? "3000");
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }
  return port;
}

const port = parsePort(process.env.PORT);
const hostname = process.env.HOST?.trim() || "0.0.0.0";

const server = serve({ fetch: app.fetch, hostname, port }, (info) => {
  console.log(`ClankerOverflow team server listening on http://${info.address}:${info.port}`);
});

function shutdown(signal: string) {
  console.log(`Received ${signal}; closing ClankerOverflow team server.`);
  server.close((error) => {
    if (error) {
      console.error("Failed to close the team server", error);
      process.exitCode = 1;
    }
  });
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
