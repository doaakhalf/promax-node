// Fixed locations and ports of the isolated demo. Nothing here comes from the real .env.
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

export const DEMO_DIR = fs.realpathSync(path.dirname(fileURLToPath(import.meta.url)));
export const REPO_DIR = path.dirname(DEMO_DIR);
export const RUNTIME_DIR = path.join(DEMO_DIR, ".runtime");
export const APP_DIR = path.join(RUNTIME_DIR, "app");
export const DB_DIR = path.join(RUNTIME_DIR, "db");
export const TMP_DIR = path.join(RUNTIME_DIR, "tmp");
export const LOG_DIR = path.join(RUNTIME_DIR, "logs");
export const CLOCK_FILE = path.join(RUNTIME_DIR, "clock.json");
export const STATE_FILE = path.join(RUNTIME_DIR, "state.json");

export const MONGO_PORT = 27099;
export const API_PORT = 3100;
export const DASHBOARD_PORT = 4300;
export const MONGO_URI = `mongodb://127.0.0.1:${MONGO_PORT}/promax_demo`;
export const API_URL = `http://127.0.0.1:${API_PORT}`;

// The demo clock starts here, so payout periods (1-16 / 17-end) are predictable.
export const DEMO_START = "2027-01-01T10:00:00.000Z";

// Local demo accounts only. They exist nowhere but in the demo database.
export const DEMO_PASSWORD = "Demo1234!";
export const ADMIN_OBJECT_ID = "aaaaaaaaaaaaaaaaaaaaaaaa";

/** The dashboard hardcodes the allowed admin email and API key; read them from its source. */
export const readDashboardSettings = () => {
  const source = fs.readFileSync(
    path.join(REPO_DIR, "admin-dashboard-angular/src/environments/environment.ts"),
    "utf8"
  );
  const pick = (key) => source.match(new RegExp(`${key}:\\s*'([^']+)'`))?.[1];
  return { adminEmail: pick("allowedAdminEmail"), clientApiKey: pick("clientApiKey") };
};

export const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
};
