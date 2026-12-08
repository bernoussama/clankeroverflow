import http from "node:http";
import https from "node:https";

const port = Number(process.env.EGRESS_LISTEN_PORT ?? "3128");
const upstreamIdleTimeoutMs = Number(process.env.UPSTREAM_IDLE_TIMEOUT_MS ?? "720000");
const openRouterApiKey = process.env.OPENROUTER_API_KEY;

if (!openRouterApiKey) throw new Error("OPENROUTER_API_KEY is required by the egress proxy");

const server = http.createServer((request, response) => {
  const rawUrl = request.url ?? "/";
  if (rawUrl !== "/openrouter/chat/completions") {
    response.writeHead(403, { "content-type": "text/plain" });
    response.end("destination is not allowlisted\n");
    return;
  }

  const headers = {
    ...request.headers,
    authorization: `Bearer ${openRouterApiKey}`,
    host: "openrouter.ai",
  };
  delete headers["proxy-connection"];
  delete headers["proxy-authorization"];

  const upstream = https.request(
    {
      hostname: "openrouter.ai",
      port: 443,
      method: request.method,
      path: "/api/v1/chat/completions",
      headers,
    },
    (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
      upstreamResponse.pipe(response);
    },
  );
  upstream.setTimeout(upstreamIdleTimeoutMs, () => upstream.destroy(new Error("upstream timeout")));
  upstream.on("error", () => response.destroy());
  request.pipe(upstream);
});

server.on("connect", (_request, client) => {
  client.write("HTTP/1.1 403 Forbidden\r\n\r\n");
  client.destroy();
});

server.listen(port, "0.0.0.0", () => process.stdout.write(`egress proxy listening on ${port}\n`));
