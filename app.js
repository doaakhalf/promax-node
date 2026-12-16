import dotenv from "dotenv";
// Prefer .env over any shell/Cursor-injected CLIENT_API_KEY (dotenv skips existing vars by default).
dotenv.config({ override: true });
import dns from "node:dns";
dns.setDefaultResultOrder("ipv4first");
import express from "express";
import helmet from "helmet";
import os from "os";
import fs from "fs";
import { connectToMongo } from "./db.js";
import registerModels from "./registerModels.js";
import apiRouter from "./Routes/api.js";
import signUpRouter from "./Routes/signUp.js";
import path from "path";
import { fileURLToPath } from "url";
import ExerciseRouter from "./Routes/Exercise.js";
import { initializeFirebase } from "./config/firebase.js";
import { initializeSocket } from "./config/socket.js";
import http from "http";
import { resumePendingIntroVideoTranscodes } from "./services/introVideoTranscode.js";
import { startLiveSessionScheduler } from "./services/liveSessionService.js";
import { INTRO_VIDEO_DIR, INTRO_VIDEO_PUBLIC_PREFIX } from "./utils/coachIntroVideo.js";
import { MAX_IMAGE_SIZE_MB } from "./utils/galleryConstants.js";
import { getAllowedCorsOrigins, isAllowedCorsOrigin } from "./utils/corsOrigins.js";
import requireClientApiKey from "./Middleware/requireClientApiKey.js";
import { apiLimiter } from "./Middleware/rateLimiters.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const server = http.createServer(app);

// Railway (and similar) terminate TLS upstream — needed for accurate rate-limit IPs.
app.set("trust proxy", 1);

const allowedCorsOrigins = getAllowedCorsOrigins();
console.log(`[cors] Allowed origins: ${allowedCorsOrigins.join(", ") || "(none)"}`);

// Browser clients: only trainifypro.com (+ BASE_URL for admin on this host).
// Native mobile apps usually send no Origin — those requests are allowed
// only if they also send a valid X-Api-Key (see requireClientApiKey).
app.use((req, res, next) => {
  const requestOrigin = req.headers.origin;

  if (requestOrigin) {
    if (!isAllowedCorsOrigin(requestOrigin)) {
      return res.status(403).json({
        status: "error",
        message: "Origin not allowed",
      });
    }
    res.setHeader("Access-Control-Allow-Origin", requestOrigin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Credentials", "true");
  }

  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Requested-With, X-Api-Key, X-Client-Api-Key"
  );

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  return next();
});

app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: "cross-origin" },
  })
);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
// Intro videos are stored on the Volume but keep their original public URL.
app.use(INTRO_VIDEO_PUBLIC_PREFIX, express.static(INTRO_VIDEO_DIR));
app.use(express.static(path.join(__dirname, "public")));

app.use("/api", requireClientApiKey);
app.use("/api", apiLimiter);
app.use("/api", signUpRouter);
app.use("/api", apiRouter);
app.use("/api/exercise", ExerciseRouter);

// Admin dashboard (same Railway service) — built into this folder by Dockerfile / npm run build:admin
const adminDist = path.join(
  __dirname,
  "admin-dashboard-angular",
  "dist",
  "admin-dashboard-angular",
  "browser"
);
const adminIndex = path.join(adminDist, "index.html");
const hasAdminDashboard = fs.existsSync(adminIndex);

if (hasAdminDashboard) {
  app.use(express.static(adminDist, { index: false }));

  // Prefer dashboard favicon over SPA fallback / missing public icon
  app.get("/favicon.ico", (req, res, next) => {
    const file = path.join(adminDist, "favicon.ico");
    if (fs.existsSync(file)) return res.sendFile(file);
    return next();
  });

  app.get(/^(?!\/api(?:\/|$)|\/images(?:\/|$)|\/socket\.io(?:\/|$)).*/, (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    // Never return index.html for real asset requests (favicon, js, css, …)
    if (path.extname(req.path)) return next();
    return res.sendFile(adminIndex);
  });
} else {
  app.get("/", (req, res) => {
    res.send("API WORKING");
  });
}

// Centralized error handler. ApiError instances (thrown from services/
// controllers) carry their own statusCode + user-facing message; anything
// else is treated as an unexpected 500.
app.use((err, req, res, next) => {
  console.error("Error:", err);
  if (err?.code === "LIMIT_FILE_SIZE") {
    return res.status(400).json({
      success: false,
      message: `Maximum file size is ${MAX_IMAGE_SIZE_MB} MB.`,
    });
  }
  if (err?.code === "LIMIT_FILE_COUNT" || err?.code === "LIMIT_PART_COUNT") {
    return res.status(400).json({
      success: false,
      message: "Too many files or form fields were submitted.",
    });
  }
  if (err?.code === "LIMIT_UNEXPECTED_FILE") {
    return res.status(400).json({
      success: false,
      message: "Unsupported file type or unexpected file field.",
    });
  }
  const statusCode = err?.isOperational ? err.statusCode : 500;
  res.status(statusCode).json({
    success: false,
    message: err?.isOperational ? err.message : "Server error",
    error: process.env.NODE_ENV === "development" ? err?.message || err : undefined,
    stack: process.env.NODE_ENV === "development" ? err?.stack : undefined,
  });
});

const PORT = process.env.PORT || 3000;

async function start() {
  await connectToMongo();
  registerModels();
  initializeFirebase();
  initializeSocket(server);

  server.listen(PORT, () => {
    resumePendingIntroVideoTranscodes().catch((error) => {
      console.error("Intro video transcode resume failed:", error);
    });
    startLiveSessionScheduler();
    console.log(`Server running on port ${PORT}`);
    if (hasAdminDashboard) {
      console.log("Admin dashboard served from /");
    }
  });
}

start().catch((err) => {
  console.error(err);
  process.exit(1);
});
