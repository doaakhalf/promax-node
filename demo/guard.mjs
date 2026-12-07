// Loaded with `node --import` into every demo process.
// 1) Simulated clock (demo time moves forward without rewriting any data).
// 2) Network and database lock: only the demo's own localhost services.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createRequire } from "node:module";
import { API_PORT, CLOCK_FILE, MONGO_PORT, MONGO_URI, REPO_DIR } from "./config.mjs";

const RealDate = Date;
const offsetMs = () => {
  try {
    return JSON.parse(fs.readFileSync(CLOCK_FILE, "utf8")).offsetMs || 0;
  } catch {
    return 0;
  }
};
const demoNow = () => RealDate.now() + offsetMs();

globalThis.Date = new Proxy(RealDate, {
  construct: (target, args, newTarget) =>
    Reflect.construct(target, args.length ? args : [demoNow()], newTarget),
  apply: () => new RealDate(demoNow()).toString(),
  get: (target, prop) => (prop === "now" ? demoNow : Reflect.get(target, prop)),
});

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);
const ALLOWED_PORTS = new Set([MONGO_PORT, API_PORT]); // never 27017, the machine's regular MongoDB

const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  let host;
  let port;
  let socketPath;
  if (first && typeof first === "object") {
    ({ host, port, path: socketPath } = first);
  } else if (/^\d+$/.test(String(first))) {
    port = first;
    host = typeof args[1] === "string" ? args[1] : undefined;
  } else {
    socketPath = first;
  }

  const allowed =
    !socketPath && LOOPBACK.has(host || "localhost") && ALLOWED_PORTS.has(Number(port));
  if (!allowed) {
    const error = new Error(`DEMO_GUARD: blocked connection to ${socketPath || `${host}:${port}`}`);
    error.code = "DEMO_GUARD";
    process.nextTick(() => this.destroy(error));
    return this;
  }
  return realConnect.apply(this, args);
};

// Servers started inside the demo listen on loopback only.
const realListen = net.Server.prototype.listen;
net.Server.prototype.listen = function guardedListen(...args) {
  if (/^\d+$/.test(String(args[0])) && typeof args[1] !== "string") {
    args.splice(1, 0, "127.0.0.1");
  }
  return realListen.apply(this, args);
};

const mongoose = createRequire(path.join(REPO_DIR, "package.json"))("mongoose");
const realOpenUri = mongoose.Connection.prototype.openUri;
mongoose.Connection.prototype.openUri = function guardedOpenUri(uri, ...rest) {
  if (uri !== MONGO_URI) {
    // Never print the rejected URI: it may contain credentials.
    return Promise.reject(new Error("DEMO_GUARD: only the demo database is allowed"));
  }
  return realOpenUri.call(this, uri, ...rest);
};

process.env.DEMO_GUARD_ACTIVE = "1";
