import { Router } from "express";
import { checkRole } from "../Middleware/checkRole.js";
import { createUploader } from "../config/upload.js";
import {
  getCoachLiveSettings,
  updateCoachLiveSettings,
  setCoachAvailability,
  getCoachAvailability,
  getCoachLiveInfo,
  purchasePackage,
  convertPackage,
  getMyPackages,
  freezePreview,
  freezeMyPackage,
  bookLiveSession,
  listMySessions,
  cancelLiveSession,
  joinLiveSession,
  leaveLiveSession,
  reportCaptureAttempt,
  setSessionWorkouts,
  getLiveSession,
  adminListPackages,
  adminListPendingPackages,
  adminConfirmPackage,
  adminListSessions,
  adminRestoreCredit,
  adminGetSettings,
  adminUpdateSettings,
  adminSetCoachSuspended,
  adminListLiveCoaches,
  adminCoachAvailability,
} from "../Controller/LiveSessionController.js";

const upload = createUploader("live-session-payments");

/**
 * Mounted at /api/live (auth is already applied by Routes/api.js).
 */
const LiveRouter = Router();

// ---- Coach ----
LiveRouter.get("/coach/settings", checkRole("coach"), getCoachLiveSettings);
LiveRouter.put("/coach/settings", checkRole("coach"), updateCoachLiveSettings);
LiveRouter.get("/coach/availability", checkRole("coach"), getCoachAvailability);
LiveRouter.put("/coach/availability", checkRole("coach"), setCoachAvailability);

// ---- Athlete ----
LiveRouter.get("/coaches/:coachId", checkRole("athlete"), getCoachLiveInfo);
LiveRouter.post("/packages/:coachId", checkRole("athlete"), upload.single("paymentImage"), purchasePackage);
LiveRouter.get("/my-packages", checkRole("athlete"), getMyPackages);
LiveRouter.post("/packages/:id/convert", checkRole("athlete"), upload.single("paymentImage"), convertPackage);
LiveRouter.get("/packages/:id/freeze-preview", checkRole("athlete"), freezePreview);
LiveRouter.post("/packages/:id/freeze", checkRole("athlete"), freezeMyPackage);
LiveRouter.post("/sessions", checkRole("athlete"), bookLiveSession);

// ---- Coach + athlete ----
LiveRouter.get("/sessions", checkRole("coach", "athlete"), listMySessions);
LiveRouter.get("/sessions/:id", checkRole("coach", "athlete"), getLiveSession);
LiveRouter.put("/sessions/:id/workouts", checkRole("coach"), setSessionWorkouts);
LiveRouter.post("/sessions/:id/cancel", checkRole("coach", "athlete"), cancelLiveSession);
LiveRouter.post("/sessions/:id/join", checkRole("coach", "athlete"), joinLiveSession);
LiveRouter.post("/sessions/:id/leave", checkRole("coach", "athlete"), leaveLiveSession);
LiveRouter.post("/sessions/:id/capture-attempt", checkRole("coach", "athlete"), reportCaptureAttempt);

export const AdminLiveRouter = Router();
AdminLiveRouter.use(checkRole("admin"));
AdminLiveRouter.get("/packages", adminListPackages);
AdminLiveRouter.get("/packages/pending", adminListPendingPackages);
AdminLiveRouter.put("/packages/:id/confirm", adminConfirmPackage);
AdminLiveRouter.get("/sessions", adminListSessions);
AdminLiveRouter.get("/sessions/:id", getLiveSession);
AdminLiveRouter.post("/sessions/:id/restore-credit", adminRestoreCredit);
AdminLiveRouter.post("/sessions/:id/cancel", cancelLiveSession);
AdminLiveRouter.get("/settings", adminGetSettings);
AdminLiveRouter.put("/settings", adminUpdateSettings);
AdminLiveRouter.get("/coaches", adminListLiveCoaches);
AdminLiveRouter.get("/coaches/:coachId/availability", adminCoachAvailability);
AdminLiveRouter.put("/coaches/:coachId/suspend", adminSetCoachSuspended);

export default LiveRouter;
