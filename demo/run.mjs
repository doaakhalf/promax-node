// Entry point of every demo command: re-runs the target script inside a macOS
// sandbox, with the guard preloaded and a minimal environment.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  API_PORT,
  DEMO_DIR,
  LOG_DIR,
  MONGO_PORT,
  REPO_DIR,
  RUNTIME_DIR,
  TMP_DIR,
} from "./config.mjs";

if (process.platform !== "darwin") {
  console.error("The demo needs macOS sandbox-exec; refusing to run without it.");
  process.exit(1);
}

for (const dir of [RUNTIME_DIR, TMP_DIR, LOG_DIR]) fs.mkdirSync(dir, { recursive: true });

const quote = (value) => JSON.stringify(value);
const secretFiles = [
  path.join(REPO_DIR, ".env"),
  path.join(REPO_DIR, "admin-dashboard-angular/.env"),
  ...fs
    .readdirSync(path.join(REPO_DIR, "config"))
    .filter((name) => name.endsWith(".json"))
    .map((name) => path.join(REPO_DIR, "config", name)),
];

const profile = `
(version 1)
(allow default)
(deny network-outbound)
(allow network-outbound (remote ip "localhost:${MONGO_PORT}") (remote ip "localhost:${API_PORT}"))
(deny file-read* ${secretFiles.map((file) => `(literal ${quote(file)})`).join(" ")}
  (subpath ${quote(path.join(REPO_DIR, "backups"))}))
(deny file-write*)
(allow file-write* (subpath ${quote(RUNTIME_DIR)}) (subpath "/dev"))
`;

const [script, ...args] = process.argv.slice(2);
if (!script) {
  console.error("Usage: node run.mjs <script> [args]");
  process.exit(1);
}

const child = spawn(
  "/usr/bin/sandbox-exec",
  ["-p", profile, process.execPath, path.join(DEMO_DIR, script), ...args],
  {
    stdio: "inherit",
    cwd: DEMO_DIR,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: TMP_DIR,
      TZ: "UTC",
      NODE_OPTIONS: `--import ${pathToFileURL(path.join(DEMO_DIR, "guard.mjs")).href}`,
    },
  }
);
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code) => process.exit(code ?? 1));
