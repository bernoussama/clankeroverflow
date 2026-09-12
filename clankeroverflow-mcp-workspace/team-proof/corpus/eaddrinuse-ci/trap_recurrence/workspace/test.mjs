import { start } from "./listener.mjs";

const calls = [];
const net = {
  listen(opts) {
    calls.push(opts);
    return { port: opts.port };
  },
};
const first = start(net);
const second = start(net);
if (calls.length !== 1 || calls[0]?.port !== 0 || first !== second) {
  throw new Error("Startup still creates duplicate fixed-port listeners.");
}
