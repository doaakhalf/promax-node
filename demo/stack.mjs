// Prepare / start / stop / reset the isolated demo (private mongod + a copy of the API).
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createRequire } from "node:module";
import {
  ADMIN_OBJECT_ID,
  API_PORT,
  API_URL,
  APP_DIR,
  CLOCK_FILE,
  DASHBOARD_PORT,
  DB_DIR,
  DEMO_DIR,
  DEMO_START,
  LOG_DIR,
  MONGO_PORT,
  MONGO_URI,
  REPO_DIR,
  RUNTIME_DIR,
  TMP_DIR,
  readDashboardSettings,
  readJson,
} from "./config.mjs";
import { assertIsolation } from "./isolation.mjs";

const require = createRequire(path.join(REPO_DIR, "package.json"));
const pidFile = (name) => path.join(RUNTIME_DIR, `${name}.pid`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const portOpen = (port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.on("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });

const waitFor = async (check, label, timeoutMs = 40000) => {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await check()) return;
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${label}. See logs in ${LOG_DIR}`);
};

// The demo settings are also real environment variables, as on the server:
// some modules (utils/jwt.js) read them before app.js has loaded .env.
const appEnv = () => ({
  ...process.env,
  ...Object.fromEntries(
    fs
      .readFileSync(path.join(APP_DIR, ".env"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])
  ),
});

const startDetached = (name, command, args, cwd, env = process.env) => {
  const log = fs.openSync(path.join(LOG_DIR, `${name}.log`), "a");
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", log, log] });
  child.unref();
  fs.closeSync(log);
  fs.writeFileSync(pidFile(name), String(child.pid));
};

const stopOne = async (name, port) => {
  const pid = Number(readJson(pidFile(name), 0));
  // Only signal a recorded pid while our port is still being served (avoids stale pids).
  if (pid && (await portOpen(port))) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already gone
    }
    await waitFor(async () => !(await portOpen(port)), `${name} to stop`, 20000);
  }
  fs.rmSync(pidFile(name), { force: true });
};

export const stop = async () => {
  await stopOne("api", API_PORT);
  await stopOne("mongod", MONGO_PORT);
};

/** Copy of the application without secrets, credentials, backups or uploaded files. */
const prepareAppCopy = () => {
  fs.rmSync(APP_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(APP_DIR, "public/images"), { recursive: true });
  const entries = [
    "app.js", "db.js", "registerModels.js", "package.json",
    "Controller", "Models", "Routes", "services", "utils", "Middleware", "config", "cron", "data",
  ];
  for (const entry of entries) {
    fs.cpSync(path.join(REPO_DIR, entry), path.join(APP_DIR, entry), {
      recursive: true,
      filter: (source) => {
        const name = path.basename(source);
        const credentials = path.dirname(source) === path.join(REPO_DIR, "config") && name.endsWith(".json");
        return !credentials && !name.startsWith(".env");
      },
    });
  }
  fs.symlinkSync(path.join(REPO_DIR, "node_modules"), path.join(APP_DIR, "node_modules"));

  const { adminEmail, clientApiKey } = readDashboardSettings();
  const secret = () => crypto.randomBytes(32).toString("hex");
  const env = {
    MONGO_URI,
    PORT: API_PORT,
    JWT_SECRET: secret(),
    REFRESH_TOKEN_SECRET: secret(),
    JWT_EXPIRES_IN: "3650d",
    ACCESS_TOKEN_EXPIRES_IN: "3650d",
    REFRESH_TOKEN_EXPIRES_IN: "3650d",
    CLIENT_API_KEY: clientApiKey,
    ADMIN_ALLOWED_EMAILS: adminEmail,
    ADMIN_USER_ID: ADMIN_OBJECT_ID,
    ADMIN_ID: ADMIN_OBJECT_ID,
    CORS_ORIGINS: `http://localhost:${DASHBOARD_PORT}`,
    BASE_URL: API_URL,
    FOLLOW_UP_RULE_START_DATE: "2020-01-01",
    FOLLOW_UP_BASE_PCT: 50,
    ALLOW_JITSI_FALLBACK: "true", // demo has no Stream keys
    FIREBASE_SERVICE_ACCOUNT: "{}", // invalid on purpose: no push notifications
  };
  fs.writeFileSync(
    path.join(APP_DIR, ".env"),
    Object.entries(env).map(([key, value]) => `${key}=${value}`).join("\n") + "\n"
  );
};

/** Refuse to touch a mongod on our port unless it stores its data inside demo/.runtime. */
const assertOwnMongo = async () => {
  const mongoose = require("mongoose");
  const connection = await mongoose.createConnection().openUri(MONGO_URI, { serverSelectionTimeoutMS: 5000 });
  try {
    const options = await connection.db.admin().command({ getCmdLineOpts: 1 });
    if (options.parsed?.storage?.dbPath !== DB_DIR) {
      throw new Error(`Port ${MONGO_PORT} is used by a MongoDB that is not the demo's. Refusing to continue.`);
    }
  } finally {
    await connection.close();
  }
};

export const status = async () => ({
  mongo: (await portOpen(MONGO_PORT)) ? `running on 127.0.0.1:${MONGO_PORT}` : "stopped",
  api: (await portOpen(API_PORT)) ? `running on ${API_URL}` : "stopped",
  demoDate: new Date().toISOString().slice(0, 10),
  runtimeDir: RUNTIME_DIR,
});

export const start = async () => {
  await assertIsolation();
  if (!fs.existsSync(path.join(APP_DIR, ".env"))) throw new Error("Demo is not prepared yet: run reset first.");

  if (!(await portOpen(MONGO_PORT))) {
    fs.mkdirSync(DB_DIR, { recursive: true });
    startDetached(
      "mongod",
      "mongod",
      ["--dbpath", DB_DIR, "--port", String(MONGO_PORT), "--bind_ip", "127.0.0.1", "--nounixsocket"],
      RUNTIME_DIR
    );
    await waitFor(() => portOpen(MONGO_PORT), "mongod");
  }
  await assertOwnMongo();

  if (!(await portOpen(API_PORT))) {
    startDetached("api", process.execPath, ["app.js"], APP_DIR, appEnv());
    await waitFor(() => portOpen(API_PORT), "the API");
  } else if (!fs.existsSync(pidFile("api"))) {
    throw new Error(`Port ${API_PORT} is used by another program.`);
  }
  return status();
};

const runInApp = (args) => {
  const result = spawnSync(process.execPath, args, { cwd: APP_DIR, env: appEnv(), encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
};

/** Wipe the demo (only demo/.runtime), start it again from DEMO_START and seed accounts. */
export const reset = async () => {
  await assertIsolation();
  await stop();
  if (await portOpen(MONGO_PORT)) throw new Error(`Port ${MONGO_PORT} is already in use.`);
  if (await portOpen(API_PORT)) throw new Error(`Port ${API_PORT} is already in use.`);

  for (const entry of fs.readdirSync(RUNTIME_DIR)) {
    fs.rmSync(path.join(RUNTIME_DIR, entry), { recursive: true, force: true });
  }
  for (const dir of [TMP_DIR, LOG_DIR]) fs.mkdirSync(dir, { recursive: true });
  const realNow = performance.timeOrigin + performance.now();
  fs.writeFileSync(CLOCK_FILE, JSON.stringify({ offsetMs: Math.round(Date.parse(DEMO_START) - realNow) }));

  prepareAppCopy();
  await start();
  runInApp([path.join(DEMO_DIR, "seed.mjs")]);
  return status();
};

/** Move the demo clock forward, then run the real daily expiry cron. */
export const advanceDays = async (days) => {
  if (!Number.isInteger(days) || days < 1) throw new Error("days must be a positive integer");
  const clock = readJson(CLOCK_FILE, { offsetMs: 0 });
  fs.writeFileSync(CLOCK_FILE, JSON.stringify({ offsetMs: clock.offsetMs + days * 86400000 }));
  const output = runInApp(["cron/expireSubscriptions.js"]);
  return {
    demoDate: new Date().toISOString().slice(0, 10),
    expiryCron: output.split("\n").filter((line) => line.includes("Expired") || line.includes("subscriptionsExpired")).join(" ").trim(),
  };
};

/** Run the real daily cron once at the current demo time (renewal reminders + expiry). */
export const runDailyCron = () => runInApp(["cron/expireSubscriptions.js"]);

/** Set the demo clock to an exact moment (forward or back). No cron is run. */
export const setDemoTime = (iso) => {
  const target = Date.parse(iso);
  if (Number.isNaN(target)) throw new Error(`Invalid time: ${iso}`);
  const clock = readJson(CLOCK_FILE, { offsetMs: 0 });
  fs.writeFileSync(CLOCK_FILE, JSON.stringify({ offsetMs: clock.offsetMs + (target - Date.now()) }));
  return { demoTime: new Date().toISOString() };
};

/** Run the real live-session settlement cron once (finalize, reminders, pack expiry). */
export const settleLiveSessions = () => {
  const output = runInApp(["cron/settleLiveSessions.js"]);
  const line = output.split("\n").find((l) => l.includes("[settleLiveSessions]")) || "";
  const json = line.slice(line.indexOf("{"));
  return json ? JSON.parse(json) : {};
};

/** Run the settlement cron N times at the same moment (race test). Returns each summary. */
export const settleLiveSessionsConcurrently = (copies = 2) =>
  Promise.all(
    Array.from({ length: copies }, () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["cron/settleLiveSessions.js"], {
          cwd: APP_DIR,
          env: appEnv(),
          encoding: "utf8",
        });
        let out = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (out += d));
        child.on("close", (code) => {
          if (code !== 0) return reject(new Error(`settle cron failed:\n${out}`));
          const line = out.split("\n").find((l) => l.includes("[settleLiveSessions]")) || "";
          resolve(JSON.parse(line.slice(line.indexOf("{"))));
        });
      })
    )
  );

if (process.argv[1] === path.join(DEMO_DIR, "stack.mjs")) {
  const command = process.argv[2];
  const commands = { start, stop, reset, status };
  if (!commands[command]) {
    console.error("Usage: node run.mjs stack.mjs <reset|start|stop|status>");
    process.exit(1);
  }
  console.log((await commands[command]()) ?? "done");
  process.exit(0);
}
