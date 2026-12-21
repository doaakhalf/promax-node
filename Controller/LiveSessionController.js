import Coach from "../Models/Coach.js";
import Athlete from "../Models/Athlete.js";
import LiveSession from "../Models/LiveSession.js";
import LiveSessionPackage from "../Models/LiveSessionPackage.js";
import CoachAvailabilitySlot from "../Models/CoachAvailabilitySlot.js";
import LiveSessionSettings, {
  getLiveSessionSettings,
  LIVE_SESSION_DEFAULTS,
} from "../Models/LiveSessionSettings.js";
import Workout from "../Models/Workout.js";
import mongoose from "mongoose";
import NotificationService from "../services/NotificationService.js";
import { buildWorkoutSnapshot } from "../services/workoutSnapshotService.js";
import {
  LiveSessionError,
  bookSession,
  bookSessions,
  previewFreeze,
  freezePackage,
  cancelSession,
  joinSession,
  leaveSession,
  restoreCredit,
  recordCaptureAttempt,
  packRemainingValue,
  coachRequiredMinutes,
} from "../services/liveSessionService.js";
import { getLivePackAmounts, isValidLivePackSize, LIVE_PACK_SIZES } from "../utils/liveSessionPricing.js";
import { displayName } from "../utils/displayName.js";
import { getCallSessionInfo } from "../services/videoRoomService.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const handle = (fn) => async (req, res) => {
  try {
    return await fn(req, res);
  } catch (err) {
    if (err instanceof LiveSessionError) {
      return res.status(err.status).json({
        status: "error",
        code: err.code,
        message: err.message,
        ...err.extra,
      });
    }
    console.error("[LiveSession]", err);
    return res.status(500).json({ message: "Internal server error", error: err?.message });
  }
};

const roleOf = (req) => req.user?.role_id?.name;

// Some users were saved with a path built without a file ("images/users/undefined").
// That is not an image: give the app null so it falls back to the initials.
const cleanImage = (path) =>
  typeof path === "string" && path && !/\/(undefined|null)$/.test(path) ? path : null;

// { profileImage } only when the query loaded the field (never a bogus path).
const imageOf = (user) =>
  user && user.profileImage !== undefined ? { profileImage: cleanImage(user.profileImage) } : {};

const toPackageDto = (pack, { full = false } = {}) => ({
  id: pack._id,
  coachId: pack.coachId?._id || pack.coachId,
  athleteId: pack.athleteId?._id || pack.athleteId,
  coach: pack.coachId?.firstName
    ? { id: pack.coachId._id, name: displayName(pack.coachId, { full }), ...imageOf(pack.coachId) }
    : undefined,
  athlete: pack.athleteId?.firstName
    ? { id: pack.athleteId._id, name: displayName(pack.athleteId, { full }), ...imageOf(pack.athleteId) }
    : undefined,
  sessions: pack.sessions,
  remaining: pack.remaining,
  amount: pack.amount,
  creditApplied: pack.creditApplied,
  pricePerSession: pack.pricePerSession,
  currency: pack.currency,
  paymentStatus: pack.paymentStatus,
  paymentImage: pack.paymentImage,
  paymentMethod: pack.paymentMethod,
  transactionId: pack.transactionId,
  status: pack.status,
  startDate: pack.startDate,
  bookableUntil: pack.bookableUntil,
  coachCancelCount: pack.coachCancelCount,
  freezes: (pack.freezes || []).map((f) => ({
    startAt: f.startAt,
    endAt: f.endAt,
    returnedSessions: f.returnedSessionIds?.length || 0,
  })),
  frozenNow: (pack.freezes || []).some((f) => new Date() >= f.startAt && new Date() < f.endAt),
  createdAt: pack.createdAt,
});

const toSessionDto = (s, extra = {}, { full = false } = {}) => ({
  id: s._id,
  packageId: s.packageId,
  coachId: s.coachId?._id || s.coachId,
  athleteId: s.athleteId?._id || s.athleteId,
  coach: s.coachId?.firstName
    ? { id: s.coachId._id, name: displayName(s.coachId, { full }), ...imageOf(s.coachId) }
    : undefined,
  athlete: s.athleteId?.firstName
    ? {
        id: s.athleteId._id,
        name: displayName(s.athleteId, { full }),
        // Only when the query loaded them (so the app can show the photo, not just initials).
        ...imageOf(s.athleteId),
        ...(s.athleteId.gender !== undefined && { gender: s.athleteId.gender || null }),
        ...(s.athleteId.dateOfBirth !== undefined && { dateOfBirth: s.athleteId.dateOfBirth || null }),
      }
    : undefined,
  startAt: s.startAt,
  endAt: s.endAt,
  status: s.status,
  settlement: s.settlement,
  coachJoinedAt: s.coachJoinedAt,
  athleteJoinedAt: s.athleteJoinedAt,
  coachMinutes: s.coachMinutes,
  athleteMinutes: s.athleteMinutes,
  cancelledAt: s.cancelledAt,
  cancelReason: s.cancelReason || null,
  // How long before the session started it was cancelled (hours, 1 decimal).
  cancelledHoursBefore:
    s.cancelledAt && s.startAt
      ? Math.round(((new Date(s.startAt) - new Date(s.cancelledAt)) / 3600000) * 10) / 10
      : null,
  restoredAt: s.restoredAt || null,
  captureAttempts: s.captureAttempts?.length || 0,
  workoutsCount: s.workouts?.length || 0,
  pricePerSession: s.pricePerSession,
  coachNetPerSession: s.coachNetPerSession,
  coachAmount: s.coachAmount ?? (s.settlement === "to_coach" ? s.coachNetPerSession : null),
  platformFeePerSession: s.platformFeePerSession,
  payoutId: s.payoutId || null,
  ...extra,
});


const OUTCOME_TEXT = {
  scheduled: "Not started yet.",
  in_progress: "The session is in progress.",
  settling: "Being settled.",
  completed: "Completed: both attended long enough.",
  cancelled_by_athlete: "Cancelled by the athlete.",
  cancelled_by_coach: "Cancelled by the coach.",
  cancelled_by_admin: "Cancelled by an admin.",
  cancelled_by_freeze: "Returned to the athlete's balance because of a freeze.",
  no_show_athlete: "The athlete did not attend (the coach was there).",
  no_show_coach: "The coach did not attend (credit returned to the athlete).",
  no_show_both: "Nobody attended.",
};

const minutesBetween = (a, b) => (a && b ? Math.round(((new Date(a) - new Date(b)) / 60000) * 10) / 10 : null);


/**
 * What the join button should do for this user right now.
 * action: "join" (first time), "rejoin" (was in the room before), or null.
 */
const joinInfo = (s, settings, role) => {
  const opensAt = new Date(new Date(s.startAt).getTime() - settings.joinOpensMinutesBefore * 60000);
  const closesAt = new Date(s.endAt);
  const now = new Date();
  const open = ["scheduled", "in_progress"].includes(s.status) && now >= opensAt && now < closesAt;
  const joinedAt = role === "coach" ? s.coachJoinedAt : s.athleteJoinedAt;
  return {
    canJoin: open,
    action: open ? (joinedAt ? "rejoin" : "join") : null,
    opensAt,
    closesAt,
  };
};

/** Admin-only report of what happened in the call. */
const buildCallReport = async (s) => {
  const settings = await getLiveSessionSettings();
  const party = (joinedAt, minutes, required, current) => ({
    joinedAt: joinedAt || null,
    // Minutes after the scheduled start (negative = early).
    joinedMinutesAfterStart: minutesBetween(joinedAt, s.startAt),
    minutes: minutes || 0,
    requiredMinutes: required,
    metRequirement: (minutes || 0) >= required,
    stillInRoom: !!current,
  });
  const attempts = (s.captureAttempts || []).map((a) => {
    const uid = String(a.userId);
    const isCoach = uid === String(s.coachId?._id || s.coachId);
    const u = isCoach ? s.coachId : s.athleteId;
    const name = [u?.firstName, u?.lastName].filter(Boolean).join(" ").trim() || null;
    return { who: isCoach ? "coach" : "athlete", name, userId: uid, at: a.at, type: a.type };
  });
  return {
    roomId: s.roomId,
    scheduledStartAt: s.startAt,
    scheduledEndAt: s.endAt,
    coach: party(
      s.coachJoinedAt,
      s.coachMinutes,
      coachRequiredMinutes(
        { athleteMinutes: s.athleteMinutes, athleteJoined: Boolean(s.athleteJoinedAt) },
        settings
      ),
      s.coachCurrentJoinAt
    ),
    athlete: party(s.athleteJoinedAt, s.athleteMinutes, settings.completeMinutes, s.athleteCurrentJoinAt),
    provider: await getCallSessionInfo(s.roomId),
    captureAttempts: attempts,
    outcome: {
      status: s.status,
      text: OUTCOME_TEXT[s.status] || s.status,
      settlement: s.settlement,
      coachAmount: s.coachAmount ?? null,
      settledAt: s.settledAt || null,
    },
  };
};

/* ------------------------------------------------------------------ */
/* Coach                                                               */
/* ------------------------------------------------------------------ */

export const getCoachLiveSettings = handle(async (req, res) => {
  const coach = await Coach.findOne({ userId: req.userId }).lean();
  if (!coach) return res.status(404).json({ message: "Coach not found" });
  const settings = await getLiveSessionSettings();
  const per = getLivePackAmounts(coach.liveHourlyPriceEgp || 0, 1, settings.platformMarkupPct);
  return res.json({
    liveSessionsEnabled: !!coach.liveSessionsEnabled,
    liveHourlyPriceEgp: coach.liveHourlyPriceEgp,
    athletePricePerSession: per.pricePerSession,
    notesAccepted: !!coach.liveNotesAcceptedAt,
    suspended: !!coach.liveSuspended,
    cancelCount: coach.liveCancelCount || 0,
    noShowCount: coach.liveNoShowCount || 0,
    warningCount: coach.liveWarningCount || 0,
  });
});

export const updateCoachLiveSettings = handle(async (req, res) => {
  const { liveSessionsEnabled, liveHourlyPriceEgp, acceptNotes } = req.body;
  const coach = await Coach.findOne({ userId: req.userId });
  if (!coach) return res.status(404).json({ message: "Coach not found" });

  if (liveHourlyPriceEgp !== undefined) {
    const price = Number(liveHourlyPriceEgp);
    if (!Number.isFinite(price) || price <= 0) {
      return res.status(422).json({ message: "liveHourlyPriceEgp must be greater than 0" });
    }
    coach.liveHourlyPriceEgp = price;
  }
  if (acceptNotes === true && !coach.liveNotesAcceptedAt) coach.liveNotesAcceptedAt = new Date();

  if (liveSessionsEnabled !== undefined) {
    const enable = liveSessionsEnabled === true || liveSessionsEnabled === "true";
    if (enable) {
      if (!coach.liveHourlyPriceEgp) {
        return res.status(422).json({ message: "Set the hourly price before enabling live sessions" });
      }
      if (!coach.liveNotesAcceptedAt) {
        return res.status(422).json({ message: "You must accept the live-session notes first" });
      }
    }
    coach.liveSessionsEnabled = enable;
    // Live-session coaches do not offer the weekly subscription.
    if (enable) coach.weeklySubscriptionEnabled = false;
  }
  await coach.save();
  return res.json({
    message: "Live session settings updated",
    liveSessionsEnabled: coach.liveSessionsEnabled,
    liveHourlyPriceEgp: coach.liveHourlyPriceEgp,
  });
});

const startOfUtcWeek = (d) => {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  x.setUTCDate(x.getUTCDate() - x.getUTCDay());
  return x;
};

/**
 * Body: { slots: ["2026-12-14T17:00:00Z", ...] , from?, to? }
 * Replaces the coach's OPEN slots inside [from, to) (default: min..max of the
 * slots sent). Booked slots are never touched. Each slot is one hour.
 */
export const setCoachAvailability = handle(async (req, res) => {
  const coachId = req.userId;
  const coach = await Coach.findOne({ userId: coachId }).lean();
  if (!coach?.liveSessionsEnabled) {
    return res.status(400).json({ message: "Enable live sessions first" });
  }
  const settings = await getLiveSessionSettings();
  const now = new Date();
  const input = Array.isArray(req.body.slots) ? req.body.slots : null;
  if (!input) return res.status(422).json({ message: "slots must be an array" });
  if (input.length > 500) return res.status(422).json({ message: "Too many slots" });

  const starts = [];
  for (const raw of input) {
    const d = new Date(typeof raw === "object" && raw ? raw.startAt : raw);
    if (Number.isNaN(d.getTime())) {
      return res.status(422).json({ message: "Invalid slot date", slot: raw });
    }
    if (d.getUTCMinutes() % 15 !== 0 || d.getUTCSeconds() !== 0) {
      d.setUTCSeconds(0, 0);
    }
    if (d <= now) continue;
    starts.push(d);
  }
  const unique = [...new Map(starts.map((d) => [d.getTime(), d])).values()].sort((a, b) => a - b);

  // Slots of the same coach must not overlap (one hour each).
  for (let i = 1; i < unique.length; i++) {
    if (unique[i] - unique[i - 1] < settings.sessionMinutes * 60 * 1000) {
      return res.status(422).json({ message: "Slots must not overlap", slot: unique[i] });
    }
  }

  let from = req.body.from ? new Date(req.body.from) : unique[0] || now;
  let to = req.body.to
    ? new Date(req.body.to)
    : unique.length
      ? new Date(unique[unique.length - 1].getTime() + HOUR)
      : new Date(now.getTime() + 7 * DAY);
  if (from < now) from = now;
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) {
    return res.status(422).json({ message: "Invalid from/to range" });
  }
  const maxDate = new Date(now.getTime() + 60 * DAY);
  if (to > maxDate || unique.some((d) => d > maxDate)) {
    return res.status(422).json({ message: "Slots can be set up to 60 days ahead" });
  }

  const booked = await CoachAvailabilitySlot.find({
    coachId,
    status: "booked",
    startAt: { $gte: new Date(from.getTime() - HOUR), $lt: to },
  }).select("startAt");
  const bookedTimes = booked.map((s) => s.startAt.getTime());
  const conflicts = unique.filter((d) =>
    bookedTimes.some((b) => Math.abs(b - d.getTime()) < settings.sessionMinutes * 60 * 1000)
  );
  if (conflicts.length) {
    return res.status(409).json({
      message: "Some slots overlap with already booked sessions",
      conflicts,
    });
  }

  await CoachAvailabilitySlot.deleteMany({
    coachId,
    status: "open",
    startAt: { $gte: from, $lt: to },
  });
  if (unique.length) {
    await CoachAvailabilitySlot.insertMany(
      unique.map((d) => ({
        coachId,
        startAt: d,
        endAt: new Date(d.getTime() + settings.sessionMinutes * 60 * 1000),
        weekStart: startOfUtcWeek(d),
        status: "open",
      })),
      { ordered: false }
    ).catch((err) => {
      if (err?.code !== 11000 && !err?.writeErrors) throw err;
    });
  }
  return res.json({ message: "Availability updated", count: unique.length });
});

export const getCoachAvailability = handle(async (req, res) => {
  const slots = await CoachAvailabilitySlot.find({
    coachId: req.userId,
    endAt: { $gt: new Date() },
  })
    .sort({ startAt: 1 })
    .lean();
  return res.json({ slots });
});

/* ------------------------------------------------------------------ */
/* Athlete: browse + packages                                          */
/* ------------------------------------------------------------------ */

export const getCoachLiveInfo = handle(async (req, res) => {
  const coachUserId = req.params.coachId;
  const coach = await Coach.findOne({ userId: coachUserId }).lean();
  if (!coach || !coach.liveSessionsEnabled || coach.liveSuspended || !coach.liveHourlyPriceEgp) {
    return res.status(404).json({ message: "Coach does not offer live sessions" });
  }
  const settings = await getLiveSessionSettings();
  const now = new Date();
  const horizon = new Date(now.getTime() + settings.bookingHorizonDays * DAY);
  const earliestStart = new Date(now.getTime() + settings.minBookingHoursBefore * 3600000);

  // ALL upcoming hours: open ones can be booked, the others say "booked".
  // An open hour that starts too soon is not offered (it can no longer be booked).
  const [allSlotsRaw, myPack] = await Promise.all([
    CoachAvailabilitySlot.find({
      coachId: coachUserId,
      startAt: { $gt: now, $lte: horizon },
    })
      .sort({ startAt: 1 })
      .select("startAt endAt status")
      .lean(),
    req.userId
      ? LiveSessionPackage.findOne({
          coachId: coachUserId,
          athleteId: req.userId,
          status: { $in: ["pending", "active"] },
          deletedAt: null,
        }).lean()
      : null,
  ]);

  const allSlots = allSlotsRaw.filter((x) => x.status !== "open" || x.startAt >= earliestStart);

  // Which booked hours are mine (other athletes are never named).
  const mine = req.userId
    ? await LiveSession.find({
        athleteId: req.userId,
        slotId: { $in: allSlots.filter((x) => x.status === "booked").map((x) => x._id) },
        status: { $in: ["scheduled", "in_progress"] },
      })
        .select("slotId _id")
        .lean()
    : [];
  const mineBySlot = new Map(mine.map((x) => [String(x.slotId), x._id]));
  const slots = allSlots.map((x) => ({
    _id: x._id,
    startAt: x.startAt,
    endAt: x.endAt,
    status: x.status, // "open" | "booked"
    bookedByMe: mineBySlot.has(String(x._id)),
    sessionId: mineBySlot.get(String(x._id)) || null,
  }));

  const packs = LIVE_PACK_SIZES.map((sessions) => {
    const p = getLivePackAmounts(coach.liveHourlyPriceEgp, sessions, settings.platformMarkupPct);
    return { sessions, amount: p.amount, pricePerSession: p.pricePerSession, currency: "EGP" };
  });

  return res.json({
    coachId: coachUserId,
    sessionMinutes: settings.sessionMinutes,
    packs,
    slots,
    openSlotsCount: slots.filter((x) => x.status === "open").length,
    myPackage: myPack ? toPackageDto(myPack) : null,
    rules: {
      refundWindowHours: settings.refundWindowHours,
      coachShareWindowHours: settings.coachShareWindowHours,
      bookingHorizonDays: settings.bookingHorizonDays,
      minBookingHoursBefore: settings.minBookingHoursBefore,
      packValidityDays: settings.packValidityDays,
    },
  });
});

const createPackRequest = async ({ req, coachUserId, sessions, fromPack = null }) => {
  const athleteId = req.userId;
  if (!isValidLivePackSize(sessions)) {
    throw new LiveSessionError(422, "INVALID_PACK", "sessions must be 8 or 12");
  }
  const coach = await Coach.findOne({ userId: coachUserId }).populate("userId").lean();
  if (!coach || !coach.liveSessionsEnabled || coach.liveSuspended || !coach.liveHourlyPriceEgp) {
    throw new LiveSessionError(400, "COACH_NOT_AVAILABLE", "Coach does not offer live sessions");
  }
  if (coach.userId?.status !== "active") {
    throw new LiveSessionError(403, "COACH_INACTIVE", "Coach is inactive");
  }

  const clash = await LiveSessionPackage.findOne({
    athleteId,
    coachId: coachUserId,
    status: { $in: ["pending", "active"] },
    deletedAt: null,
  }).lean();
  if (clash) {
    throw new LiveSessionError(
      400,
      "PACKAGE_EXISTS",
      "You already have an active or pending live package with this coach"
    );
  }

  const settings = await getLiveSessionSettings();
  const amounts = getLivePackAmounts(coach.liveHourlyPriceEgp, Number(sessions), settings.platformMarkupPct);

  let creditApplied = 0;
  if (fromPack) creditApplied = Math.min(packRemainingValue(fromPack), amounts.amount);
  const amountToPay = Math.round((amounts.amount - creditApplied) * 100) / 100;

  const file = req.file;
  const paymentImage = file ? `/images/${req.uploadFolder}/${file.filename}` : null;

  const pack = await LiveSessionPackage.create({
    athleteId,
    coachId: coachUserId,
    sessions: Number(sessions),
    remaining: Number(sessions),
    amount: amountToPay,
    platformFee: amounts.platformFee,
    coachNetAmount: amounts.coachNetAmount,
    pricePerSession: amounts.pricePerSession,
    coachNetPerSession: amounts.coachNetPerSession,
    creditApplied,
    convertedFromPackageId: fromPack?._id || null,
    paymentMethod: req.body.paymentMethod || "instapay",
    transactionId: req.body.transactionId || null,
    paymentImage,
    paymentStatus: "pending",
    status: "pending",
  });

  NotificationService.sendNotification({
    recipientId: process.env.ADMIN_USER_ID,
    senderId: athleteId,
    type: "live_package_request",
    title: "طلب باقة جلسات أونلاين",
    message: `طلب باقة ${sessions} جلسة أونلاين من ${displayName(req.user)} إلى ${displayName(coach.userId)}. يرجى المراجعة.`,
    data: { packageId: pack._id.toString(), athleteId: String(athleteId) },
  }).catch((err) => console.error("[liveSession] admin notify failed", err?.message));

  return pack;
};

export const purchasePackage = handle(async (req, res) => {
  const pack = await createPackRequest({
    req,
    coachUserId: req.params.coachId,
    sessions: Number(req.body.sessions),
  });
  return res.status(201).json({ message: "Package request created", package: toPackageDto(pack) });
});

/**
 * Convert what is left of a live package into a new package (any coach).
 * No cash refund: remaining value is deducted from the new price.
 */
export const convertPackage = handle(async (req, res) => {
  const old = await LiveSessionPackage.findOne({
    _id: req.params.id,
    athleteId: req.userId,
    status: "active",
    deletedAt: null,
  });
  if (!old) return res.status(404).json({ message: "Active package not found" });
  if (old.remaining <= 0) {
    return res.status(400).json({ message: "No remaining sessions to convert" });
  }
  const pending = await LiveSession.countDocuments({
    packageId: old._id,
    status: { $in: ["scheduled", "in_progress"] },
  });
  if (pending > 0) {
    return res.status(400).json({
      code: "HAS_UPCOMING_SESSIONS",
      message: "Cancel or finish upcoming sessions before converting this package",
    });
  }
  const targetCoachId = req.body.coachId;
  if (!targetCoachId) return res.status(422).json({ message: "coachId is required" });

  // Close the old pack first so it cannot be used twice; reopened if admin rejects.
  old.status = "converted";
  await old.save();
  try {
    const pack = await createPackRequest({
      req,
      coachUserId: targetCoachId,
      sessions: Number(req.body.sessions),
      fromPack: old,
    });
    return res.status(201).json({
      message: "Conversion request created",
      creditApplied: pack.creditApplied,
      amountToPay: pack.amount,
      package: toPackageDto(pack),
    });
  } catch (err) {
    old.status = "active";
    await old.save();
    throw err;
  }
});

export const freezePreview = handle(async (req, res) => {
  const data = await previewFreeze({
    athleteId: req.userId,
    packageId: req.params.id,
    startDate: req.query.startDate,
  });
  return res.json(data);
});

/** Body: { startDate: "YYYY-MM-DD", acknowledgeSessions?: true } */
export const freezeMyPackage = handle(async (req, res) => {
  const { pack, returned, startAt, endAt } = await freezePackage({
    athleteId: req.userId,
    packageId: req.params.id,
    startDate: req.body?.startDate,
    acknowledgeSessions: req.body?.acknowledgeSessions === true,
  });
  return res.status(201).json({
    message: "Package frozen",
    freeze: { startAt, endAt },
    returnedSessions: returned.map((x) => ({ id: x._id, startAt: x.startAt })),
    package: toPackageDto(pack),
  });
});

export const getMyPackages = handle(async (req, res) => {
  const packs = await LiveSessionPackage.find({ athleteId: req.userId, deletedAt: null })
    .populate("coachId", "firstName lastName profileImage")
    .sort({ createdAt: -1 })
    .lean();
  return res.json({ packages: packs.map(toPackageDto) });
});

/**
 * Body: { packageId, slotId } for one session, or { packageId, slotIds: [...] }
 * for several at once (all or nothing).
 */
export const bookLiveSession = handle(async (req, res) => {
  const { packageId, slotId, slotIds } = req.body;
  if (!packageId || (!slotId && !Array.isArray(slotIds))) {
    return res.status(422).json({ message: "packageId and slotId (or slotIds) are required" });
  }
  if (Array.isArray(slotIds)) {
    const sessions = await bookSessions({ athleteId: req.userId, packageId, slotIds });
    return res.status(201).json({
      message: sessions.length > 1 ? "Sessions booked" : "Session booked",
      sessions: sessions.map((s) => toSessionDto(s)),
    });
  }
  const session = await bookSession({ athleteId: req.userId, packageId, slotId });
  return res.status(201).json({ message: "Session booked", session: toSessionDto(session) });
});

/* ------------------------------------------------------------------ */
/* Sessions (coach + athlete)                                          */
/* ------------------------------------------------------------------ */

export const listMySessions = handle(async (req, res) => {
  const role = roleOf(req);
  const field = role === "coach" ? "coachId" : "athleteId";
  const filter = { [field]: req.userId };
  if (req.query.status) filter.status = req.query.status;
  if (req.query.upcoming === "true") {
    filter.status = { $in: ["scheduled", "in_progress"] };
  }
  const sessions = await LiveSession.find(filter)
    .populate("coachId", "firstName lastName profileImage")
    .populate("athleteId", "firstName lastName profileImage gender")
    .sort({ startAt: req.query.upcoming === "true" ? 1 : -1 })
    .limit(100)
    .lean();

  // dateOfBirth lives on the Athlete profile: one query for the whole list.
  const athleteUserIds = [...new Set(sessions.map((s) => String(s.athleteId?._id || s.athleteId)))];
  const profiles = await Athlete.find({ userId: { $in: athleteUserIds } })
    .select("userId dateOfBirth")
    .lean();
  const dobByUser = new Map(profiles.map((a) => [String(a.userId), a.dateOfBirth]));
  for (const s of sessions) {
    if (s.athleteId && typeof s.athleteId === "object") {
      s.athleteId.dateOfBirth = dobByUser.get(String(s.athleteId._id)) ?? null;
    }
  }

  const settings = await getLiveSessionSettings();
  return res.json({ sessions: sessions.map((s) => toSessionDto(s, { join: joinInfo(s, settings, role) })) });
});

export const cancelLiveSession = handle(async (req, res) => {
  const session = await cancelSession({
    sessionId: req.params.id,
    userId: req.userId,
    role: roleOf(req),
    reason: req.body?.reason || null,
  });
  return res.json({
    message: "Session cancelled",
    session: toSessionDto(session),
    creditReturned: session.settlement === "to_athlete",
    packageExtension: session.extension || null,
  });
});

export const joinLiveSession = handle(async (req, res) => {
  const { session, join } = await joinSession({
    sessionId: req.params.id,
    userId: req.userId,
    displayName: displayName(req.user),
  });
  return res.json({ session: toSessionDto(session), join });
});

const MAX_SESSION_WORKOUTS = 10;

/**
 * Coach sets the exercises (and a note) of ONE session.
 * Body: { workoutIds?: string[], coachNotes?: string }. Sending workoutIds
 * replaces the list; omitting it keeps the current list.
 */
export const setSessionWorkouts = handle(async (req, res) => {
  const session = await LiveSession.findById(req.params.id);
  if (!session || String(session.coachId) !== String(req.userId)) {
    return res.status(404).json({ message: "Session not found" });
  }
  if (session.status.startsWith("cancelled")) {
    return res.status(400).json({
      status: "error",
      code: "SESSION_CANCELLED",
      message: "This session was cancelled",
    });
  }

  const { workoutIds, coachNotes } = req.body || {};
  if (workoutIds === undefined && coachNotes === undefined) {
    return res.status(422).json({ message: "workoutIds or coachNotes is required" });
  }

  if (coachNotes !== undefined) {
    if (coachNotes !== null && typeof coachNotes !== "string") {
      return res.status(422).json({ message: "coachNotes must be a string" });
    }
    if (coachNotes && coachNotes.length > 2000) {
      return res.status(422).json({ message: "coachNotes is too long (max 2000)" });
    }
    session.coachNotes = coachNotes ? coachNotes.trim() : null;
  }

  let workoutsChanged = false;
  if (workoutIds !== undefined) {
    if (!Array.isArray(workoutIds) || workoutIds.length > MAX_SESSION_WORKOUTS) {
      return res
        .status(422)
        .json({ message: `workoutIds must be an array of up to ${MAX_SESSION_WORKOUTS} ids` });
    }
    const ids = [...new Set(workoutIds.map(String))];
    if (ids.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
      return res.status(422).json({ message: "Invalid workout id" });
    }
    // Only the coach's own workouts.
    const owned = await Workout.find({ _id: { $in: ids }, userId: req.userId }).select("_id").lean();
    if (owned.length !== ids.length) {
      return res.status(404).json({ message: "Some workouts were not found" });
    }
    const snappedAt = new Date();
    const snapshots = [];
    for (const id of ids) {
      const snap = await buildWorkoutSnapshot(id, { snappedAt });
      if (snap) snapshots.push(snap);
    }
    session.workouts = snapshots;
    session.markModified("workouts");
    workoutsChanged = true;
  }
  await session.save();

  if (workoutsChanged && session.workouts.length && session.status === "scheduled") {
    NotificationService.sendNotification({
      recipientId: session.athleteId,
      senderId: req.userId,
      type: "live_session_workouts",
      title: "تمارين جلستك الأونلاين",
      message: "المدرب أضاف تمارين لجلستك الأونلاين القادمة.",
      data: { sessionId: session._id.toString() },
    }).catch((err) => console.error("[liveSession] notify failed", err?.message));
  }

  return res.json({ message: "Session updated", session: toSessionDto(session), workouts: session.workouts, coachNotes: session.coachNotes });
});

/** One session with its exercises. Coach, the athlete of the session, or admin. */
export const getLiveSession = handle(async (req, res) => {
  const session = await LiveSession.findById(req.params.id)
    .populate("coachId", "firstName lastName profileImage")
    .populate("athleteId", "firstName lastName profileImage")
    .lean();
  if (!session) return res.status(404).json({ message: "Session not found" });

  const role = roleOf(req);
  const coachId = String(session.coachId?._id || session.coachId);
  const athleteId = String(session.athleteId?._id || session.athleteId);
  const me = String(req.userId);
  const allowed = role === "admin" || (role === "coach" && me === coachId) || (role === "athlete" && me === athleteId);
  if (!allowed) return res.status(404).json({ message: "Session not found" });

  // The athlete sees the exercises of every session except cancelled ones.
  const hidden = role === "athlete" && session.status.startsWith("cancelled");
  return res.json({
    session: toSessionDto(
      session,
      role === "admin" ? {} : { join: joinInfo(session, await getLiveSessionSettings(), role) },
      { full: role === "admin" }
    ),
    workouts: hidden ? [] : session.workouts || [],
    coachNotes: hidden ? null : session.coachNotes || null,
    ...(role === "admin" ? { callReport: await buildCallReport(session) } : {}),
  });
});

export const leaveLiveSession = handle(async (req, res) => {
  const session = await leaveSession({ sessionId: req.params.id, userId: req.userId });
  return res.json({ session: toSessionDto(session) });
});

export const reportCaptureAttempt = handle(async (req, res) => {
  await recordCaptureAttempt({
    sessionId: req.params.id,
    userId: req.userId,
    type: req.body?.type,
  });
  return res.json({ message: "Recorded" });
});

/* ------------------------------------------------------------------ */
/* Admin                                                               */
/* ------------------------------------------------------------------ */

export const adminListPackages = handle(async (req, res) => {
  const filter = { deletedAt: null };
  if (req.query.status) filter.status = req.query.status;
  const packs = await LiveSessionPackage.find(filter)
    .populate("coachId", "firstName lastName profileImage")
    .populate("athleteId", "firstName lastName profileImage")
    .sort({ createdAt: -1 })
    .limit(200)
    .lean();
  return res.json({ packages: packs.map((p) => toPackageDto(p, { full: true })) });
});

const personDto = (u) =>
  u && typeof u === "object" && u.firstName !== undefined
    ? {
        id: u._id,
        name: displayName(u, { full: true }),
        email: u.email || null,
        phoneNumber: u.phoneNumber || null,
        profileImage: u.profileImage || null,
      }
    : null;

/**
 * Live packages waiting for the admin's payment decision (pagination like the
 * subscription payments list). Oldest first: the request waiting the longest
 * is on top. Decide with PUT /packages/:id/confirm.
 */
export const adminListPendingPackages = handle(async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
  const filter = { deletedAt: null, status: "pending" };

  const [packs, total] = await Promise.all([
    LiveSessionPackage.find(filter)
      .populate("coachId", "firstName lastName email phoneNumber profileImage")
      .populate("athleteId", "firstName lastName email phoneNumber profileImage")
      .sort({ createdAt: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    LiveSessionPackage.countDocuments(filter),
  ]);

  const data = packs.map((p) => ({
    id: p._id,
    type: "live_package",
    status: p.status,
    createdAt: p.createdAt,
    sessions: p.sessions,
    currency: p.currency || "EGP",
    // What the athlete transfers now (price of the pack minus any credit).
    amount: p.amount,
    creditApplied: p.creditApplied || 0,
    totalPrice: Math.round((p.amount + (p.creditApplied || 0)) * 100) / 100,
    pricePerSession: p.pricePerSession,
    // Split of the whole pack's price.
    platformFee: p.platformFee,
    coachNetAmount: p.coachNetAmount,
    coachNetPerSession: p.coachNetPerSession,
    isConversion: !!p.convertedFromPackageId,
    convertedFromPackageId: p.convertedFromPackageId || null,
    paymentMethod: p.paymentMethod,
    transactionId: p.transactionId || null,
    paymentImage: p.paymentImage || null,
    coach: personDto(p.coachId),
    athlete: personDto(p.athleteId),
  }));

  return res.json({
    success: true,
    data,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  });
});

export const adminConfirmPackage = handle(async (req, res) => {
  const { status, rejectionReason } = req.body;
  if (!["active", "rejected"].includes(status)) {
    return res.status(422).json({ message: "status must be active or rejected" });
  }
  const pack = await LiveSessionPackage.findById(req.params.id);
  if (!pack || pack.status !== "pending") {
    return res.status(404).json({ message: "Pending package not found" });
  }
  const settings = await getLiveSessionSettings();
  const now = new Date();

  pack.paymentStatus = status;
  pack.verifiedAt = now;
  pack.verifiedBy = req.userId;
  pack.rejectionReason = status === "rejected" ? rejectionReason || null : null;

  if (status === "active") {
    pack.status = "active";
    pack.startDate = now;
    pack.bookableUntil = new Date(now.getTime() + settings.packValidityDays * DAY);
  } else {
    pack.status = "rejected";
    if (pack.convertedFromPackageId) {
      await LiveSessionPackage.updateOne(
        { _id: pack.convertedFromPackageId, status: "converted" },
        { $set: { status: "active" } }
      );
    }
  }
  await pack.save();

  await NotificationService.sendNotification({
    recipientId: pack.athleteId,
    senderId: req.userId,
    type: status === "active" ? "live_package_approved" : "live_package_rejected",
    title: status === "active" ? "تم تفعيل باقة الجلسات الأونلاين" : "تم رفض باقة الجلسات الأونلاين",
    message:
      status === "active"
        ? "يمكنك الآن حجز جلساتك مع المدرب."
        : `تم رفض الطلب${rejectionReason ? `: ${rejectionReason}` : ""}`,
    data: { packageId: pack._id.toString() },
  }).catch((err) => console.error("[liveSession] notify failed", err?.message));

  return res.json({ message: "Package updated", package: toPackageDto(pack) });
});

export const adminListSessions = handle(async (req, res) => {
  const filter = {};
  if (req.query.status) filter.status = req.query.status;
  if (req.query.coachId) filter.coachId = req.query.coachId;
  if (req.query.athleteId) filter.athleteId = req.query.athleteId;
  const sessions = await LiveSession.find(filter)
    .populate("coachId", "firstName lastName")
    .populate("athleteId", "firstName lastName")
    .sort({ startAt: -1 })
    .limit(300)
    .lean();
  return res.json({ sessions: sessions.map((s) => toSessionDto(s, {}, { full: true })) });
});

export const adminRestoreCredit = handle(async (req, res) => {
  const session = await restoreCredit({ sessionId: req.params.id, adminId: req.userId });
  return res.json({ message: "Credit restored", session: toSessionDto(session) });
});

export const adminGetSettings = handle(async (req, res) => {
  return res.json({ settings: await getLiveSessionSettings() });
});

export const adminUpdateSettings = handle(async (req, res) => {
  const update = {};
  for (const key of Object.keys(LIVE_SESSION_DEFAULTS)) {
    if (req.body[key] === undefined) continue;
    const value = Number(req.body[key]);
    if (!Number.isFinite(value) || value < 0) {
      return res.status(422).json({ message: `${key} must be a non-negative number` });
    }
    update[key] = value;
  }
  if (update.lateSplitCoachPct !== undefined && update.lateSplitCoachPct > 100) {
    return res.status(422).json({ message: "lateSplitCoachPct must be between 0 and 100" });
  }
  if (
    update.coachShareWindowHours !== undefined &&
    update.coachShareWindowHours > (update.refundWindowHours ?? (await getLiveSessionSettings()).refundWindowHours)
  ) {
    return res.status(422).json({ message: "coachShareWindowHours must be <= refundWindowHours" });
  }
  await LiveSessionSettings.findOneAndUpdate({}, { $set: update }, { upsert: true, returnDocument: "after" });
  return res.json({ settings: await getLiveSessionSettings() });
});

/** Coaches that offer live sessions, with how many slots they have open / booked. */
export const adminListLiveCoaches = handle(async (req, res) => {
  const settings = await getLiveSessionSettings();
  const now = new Date();
  const coaches = await Coach.find({ $or: [{ liveSessionsEnabled: true }, { liveSuspended: true }] })
    .populate("userId", "firstName lastName email status")
    .lean();
  const ids = coaches.map((c) => c.userId?._id).filter(Boolean);

  const counts = await CoachAvailabilitySlot.aggregate([
    { $match: { coachId: { $in: ids }, endAt: { $gt: now } } },
    {
      $group: {
        _id: { coachId: "$coachId", status: "$status" },
        count: { $sum: 1 },
        next: { $min: "$startAt" },
      },
    },
  ]);
  const byCoach = new Map();
  for (const row of counts) {
    const key = String(row._id.coachId);
    const entry = byCoach.get(key) || { open: 0, booked: 0, nextOpenAt: null };
    entry[row._id.status] = row.count;
    if (row._id.status === "open") entry.nextOpenAt = row.next;
    byCoach.set(key, entry);
  }

  const rows = coaches
    .filter((c) => c.userId)
    .map((c) => {
      const c2 = byCoach.get(String(c.userId._id)) || { open: 0, booked: 0, nextOpenAt: null };
      const per = getLivePackAmounts(c.liveHourlyPriceEgp || 0, 1, settings.platformMarkupPct);
      return {
        id: c.userId._id,
        name: displayName(c.userId, { full: true }),
        enabled: !!c.liveSessionsEnabled,
        suspended: !!c.liveSuspended,
        hourlyPrice: c.liveHourlyPriceEgp,
        athletePricePerSession: per.pricePerSession,
        openSlots: c2.open,
        bookedSlots: c2.booked,
        nextOpenAt: c2.nextOpenAt,
        cancelCount: c.liveCancelCount || 0,
        noShowCount: c.liveNoShowCount || 0,
        warningCount: c.liveWarningCount || 0,
      };
    })
    .sort((a, b) => b.openSlots - a.openSlots);
  return res.json({ coaches: rows });
});

/** Upcoming slots of one coach; booked ones say which athlete booked them. */
export const adminCoachAvailability = handle(async (req, res) => {
  const slots = await CoachAvailabilitySlot.find({
    coachId: req.params.coachId,
    endAt: { $gt: new Date() },
  })
    .sort({ startAt: 1 })
    .lean();
  const sessions = await LiveSession.find({
    slotId: { $in: slots.filter((s) => s.status === "booked").map((s) => s._id) },
    status: { $in: ["scheduled", "in_progress"] },
  })
    .populate("athleteId", "firstName lastName")
    .lean();
  const bySlot = new Map(sessions.map((x) => [String(x.slotId), x]));
  return res.json({
    slots: slots.map((s) => {
      const session = bySlot.get(String(s._id));
      return {
        id: s._id,
        startAt: s.startAt,
        endAt: s.endAt,
        status: s.status,
        sessionId: session?._id || null,
        athlete: session?.athleteId ? { name: displayName(session.athleteId, { full: true }) } : null,
      };
    }),
  });
});

export const adminSetCoachSuspended = handle(async (req, res) => {
  const suspended = req.body.suspended === true || req.body.suspended === "true";
  const coach = await Coach.findOneAndUpdate(
    { userId: req.params.coachId },
    { $set: { liveSuspended: suspended } },
    { returnDocument: "after" }
  );
  if (!coach) return res.status(404).json({ message: "Coach not found" });
  return res.json({ message: "Updated", liveSuspended: coach.liveSuspended });
});
