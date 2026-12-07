// Runs the Angular admin dashboard pointed at the demo API only.
import { spawn } from "node:child_process";
import path from "node:path";
import { API_PORT, DASHBOARD_PORT, REPO_DIR } from "./config.mjs";

const target = `http://127.0.0.1:${API_PORT}`; // the demo API listens on IPv4 loopback
console.log(`Demo dashboard: http://localhost:${DASHBOARD_PORT}  →  ${target}`);
spawn("npm", ["start", "--", "--port", String(DASHBOARD_PORT)], {
  cwd: path.join(REPO_DIR, "admin-dashboard-angular"),
  stdio: "inherit",
  env: { ...process.env, API_TARGET: target },
}).on("exit", (code) => process.exit(code ?? 0));
