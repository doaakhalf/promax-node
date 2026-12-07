// Proves the isolation before anything starts. Every probe MUST fail.
import { spawnSync } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { createRequire } from "node:module";
import { DEMO_DIR, REPO_DIR } from "./config.mjs";

// Runs without the guard, so it tests the operating-system sandbox on its own.
const SANDBOX_PROBES = `
const fs = require("node:fs"), net = require("node:net"), path = require("node:path");
const [repo, demo] = process.argv.slice(1);
const blocked = (error) => error?.code === "EPERM";
const attempt = (fn) => { try { fn(); return false; } catch (e) { return blocked(e); } };
const connect = (host, port) => new Promise((resolve) => {
  const socket = net.connect({ host, port });
  const done = (ok) => { socket.destroy(); resolve(ok); };
  socket.setTimeout(4000, () => done(false));
  socket.on("connect", () => done(false));
  socket.on("error", (e) => done(blocked(e)));
});
const write = (file) => attempt(() => { fs.writeFileSync(file, "x", { flag: "wx" }); fs.unlinkSync(file); });
(async () => {
  const results = {
    "read the real .env": attempt(() => fs.closeSync(fs.openSync(path.join(repo, ".env"), "r"))),
    "list the backups folder": attempt(() => fs.readdirSync(path.join(repo, "backups"))),
    "write into public/images": write(path.join(repo, "public/images/.demo-probe")),
    "write into the project folder": write(path.join(demo, ".demo-probe")),
    "connect to the internet": await connect("1.1.1.1", 443),
    "connect to the regular MongoDB (27017)": await connect("127.0.0.1", 27017),
  };
  console.log(JSON.stringify(results));
})();
`;

const guardSocketProbe = (host, port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port });
    socket.on("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("error", (error) => resolve(error.code === "DEMO_GUARD"));
  });

export const checkIsolation = async () => {
  const child = spawnSync(process.execPath, ["-e", SANDBOX_PROBES, REPO_DIR, DEMO_DIR], {
    env: { ...process.env, NODE_OPTIONS: "" },
    encoding: "utf8",
  });
  if (child.status !== 0) throw new Error(`Isolation probes failed to run: ${child.stderr}`);
  const results = Object.entries(JSON.parse(child.stdout)).map(([name, ok]) => ({
    layer: "macOS sandbox",
    name,
    ok,
  }));

  const mongoose = createRequire(path.join(REPO_DIR, "package.json"))("mongoose");
  const remoteDbRejected = await mongoose
    .createConnection()
    .openUri("mongodb://example.invalid:27099/other")
    .then(() => false)
    .catch((error) => error.message.startsWith("DEMO_GUARD"));
  results.push(
    { layer: "Node guard", name: "connect to another database", ok: remoteDbRejected },
    { layer: "Node guard", name: "open an external socket", ok: await guardSocketProbe("1.1.1.1", 443) }
  );
  return results;
};

export const assertIsolation = async () => {
  const results = await checkIsolation();
  const leaks = results.filter((result) => !result.ok);
  if (leaks.length) {
    throw new Error(
      `Isolation check failed, demo not started. Was NOT blocked: ${leaks.map((l) => l.name).join(", ")}`
    );
  }
  return results;
};
