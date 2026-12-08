let server;
export function start(net) {
  if (server) return server;
  server = net.listen({ port: 0 });
  return server;
}
