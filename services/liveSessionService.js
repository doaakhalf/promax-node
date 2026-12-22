import mongoose from "mongoose";
import LiveSession from "../Models/LiveSession.js";
import LiveSessionPackage from "../Models/LiveSessionPackage.js";
import CoachAvailabilitySlot from "../Models/CoachAvailabilitySlot.js";
import Coach from "../Models/Coach.js";
import { getLiveSessionSettings } from "../Models/LiveSessionSettings.js";
import User from "../Models/User.js";
import { displayName } from "../utils/displayName.js";
import NotificationService from "./NotificationService.js";
import { sendRenewalReminders } from "./renewalReminderService.js";
import { sendEngagementNudges } from "./engagementNudgeService.js";
import { createRoomId, buildJoinPayload, endCall } from "./videoRoomService.js";

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const STALE_CLAIM_MS = 10 * MINUTE;

export class LiveSessionError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const notify = async (payload) => {
  try {
    await NotificationService.sendNotification(payload);
  } catch (err) {
    console.error("[liveSession] notification failed", err?.message);
  }
};

const minutesBetween = (a, b) => Math.max(0, (b.getTime() - a.getTime()) / MINUTE);

const STARTING_REMINDER_MINUTES = 10;

const nameOf = async (id) => {
  if (!id) return "";
  const u = await User.findById(id).select("firstName lastName").lean();
  return u ? displayName(u) : "";
};


/* ------------------------------------------------------------------ */
/* Pure rules                                                          */
/* ------------------------------------------------------------------ */

/**
 * Money outcome when the ATHLETE cancels.
 *  - more than refundWindowHours before start  -> credit back to athlete
 *  - between coachShareWindowHours and refundWindowHours -> split: the coach
 *    keeps lateSplitCoachPct of his share (75%), the app the rest (25%)
 *  - inside coachShareWindowHours -> the whole coach share to the coach
 */
export const athleteCancelOutcome = (startAt, now, settings) => {
  const hoursBefore = (startAt.getTime() - now.getTime()) / HOUR;
  if (hoursBefore > settings.refundWindowHours) {
    return { settlement: "to_athlete", hoursBefore };
  }
  if (hoursBefore > settings.coachShareWindowHours) {
    return { settlement: "split", hoursBefore };
  }
  return { settlement: "to_coach", hoursBefore };
};

/** What the coach earns from one session for a given settlement. */
export const coachAmountFor = (session, settlement, settings) => {
  const net = session.coachNetPerSession || 0;
  if (settlement === "to_coach") return net;
  if (settlement === "split") return Math.round(net * settings.lateSplitCoachPct) / 100;
  return 0;
};

/** Minutes a participant was in the room, closing any open interval. */
export const presenceMinutes = (stored, currentJoinAt, endAt, now) => {
  let total = stored || 0;
  if (currentJoinAt) {
    const until = now < endAt ? now : endAt;
    total += minutesBetween(currentJoinAt, until);
  }
  return total;
};

/**
 * Decide the final status + settlement of a finished session from presence.
 */
export const coachRequiredMinutes = ({ athleteMinutes, athleteJoined }, settings) =>
  athleteJoined || athleteMinutes > 0
    ? settings.coachMinutesWhenAthleteJoined ?? settings.completeMinutes
    : settings.noShowMinutes;

// `athleteJoined` comes from the recorded join time, so entering the room
// counts as "joined" even if the athlete stayed only a few seconds.
export const decideOutcome = (
  { coachMinutes, athleteMinutes, athleteJoined: athleteEntered = false },
  settings
) => {
  const athleteJoined = athleteEntered || athleteMinutes > 0;
  const athleteCounted = athleteMinutes >= settings.completeMinutes;
  // Athlete came in: the coach must stay the full time. Athlete never came: the
  // coach only has to wait noShowMinutes.
  const coachPresent = coachMinutes >= coachRequiredMinutes({ athleteMinutes, athleteJoined }, settings);

  if (coachPresent && athleteCounted) {
    return { status: "completed", settlement: "to_coach" };
  }
  if (coachPresent) {
    // Coach was there; athlete missing or left too early.
    return { status: "no_show_athlete", settlement: "to_coach" };
  }
  if (athleteJoined) {
    return { status: "no_show_coach", settlement: "to_athlete", coachStrike: true };
  }
  return { status: "no_show_both", settlement: "to_platform" };
};

/* ------------------------------------------------------------------ */
/* Credit helpers                                                      */
/* ------------------------------------------------------------------ */

const returnCredit = async (packageId) => {
  const pack = await LiveSessionPackage.findById(packageId);
  if (!pack) return null;
  if (pack.remaining < pack.sessions) pack.remaining += 1;
  if (pack.status === "exhausted") pack.status = "active";
  await pack.save();
  return pack;
};

const consumeCredit = async (packageId, now) => {
  const pack = await LiveSessionPackage.findOneAndUpdate(
    {
      _id: packageId,
      status: "active",
      remaining: { $gt: 0 },
      bookableUntil: { $gte: now },
    },
    { $inc: { remaining: -1 } },
    { returnDocument: "after" }
  );
  return pack;
};

/* ------------------------------------------------------------------ */
/* Coach strikes                                                       */
/* ------------------------------------------------------------------ */

const applyCoachStrike = async ({ coachId, kind, packageId, settings, session }) => {
  const field = kind === "cancel" ? "liveCancelCount" : "liveNoShowCount";
  const coach = await Coach.findOneAndUpdate(
    { userId: coachId },
    { $inc: { [field]: 1 } },
    { returnDocument: "after" }
  );
  if (!coach) return;

  let packCancels = 0;
  let packSessions = 8;
  if (packageId && kind === "cancel") {
    const pack = await LiveSessionPackage.findByIdAndUpdate(
      packageId,
      { $inc: { coachCancelCount: 1 } },
      { returnDocument: "after" }
    );
    packCancels = pack?.coachCancelCount || 0;
    packSessions = pack?.sessions || 8;
  }

  const totalStrikes = (coach.liveCancelCount || 0) + (coach.liveNoShowCount || 0);
  const packCap =
    packSessions === 12 ? settings.maxCoachCancelsPerPack12 : settings.maxCoachCancelsPerPack8;
  const shouldWarn =
    totalStrikes >= settings.coachWarnAfterCancels ||
    (kind === "cancel" && packCap > 0 && packCancels > packCap);

  if (shouldWarn) coach.liveWarningCount = (coach.liveWarningCount || 0) + 1;

  // Every time: tell the coach that this hurts his position, and where the limits are.
  // The wording names what he actually did (cancelled OR did not show up), never both.
  const isCancel = kind === "cancel";
  const what = isCancel ? "إلغاؤك لجلسة أونلاين" : "غيابك عن جلسة أونلاين";
  const countText = isCancel
    ? `إجمالي إلغاءاتك: ${coach.liveCancelCount || 0}.`
    : `إجمالي غيابك: ${coach.liveNoShowCount || 0}.`;
  const lessOf = isCancel ? "الأقل إلغاءً" : "الأقل غيابًا";
  const noneOf = isCancel ? "اللي ما لغوش" : "اللي ما غابوش";
  const warnAfter = settings.coachWarnAfterCancels;
  const maxTotal = settings.maxCoachCancelsTotal;
  const message =
    `${what} بيأثر على ترتيبك في نتائج البحث. ${countText} ` +
    (totalStrikes >= warnAfter
      ? `وصلت للحد، فبتظهر بعد المدربين ${lessOf}.`
      : `لو وصلت لـ ${warnAfter} هتظهر بعد المدربين ${noneOf}.`) +
    (maxTotal > 0 ? ` ولو وصلت لـ ${maxTotal} هيتوقف ظهورك في الجلسات الأونلاين.` : "");
  await notify({
    recipientId: coachId,
    type: "live_coach_warning",
    title: isCancel
      ? shouldWarn ? "تنبيه: إلغاؤك للجلسات بيأثر على ترتيبك" : "الإلغاء بيأثر على ترتيبك"
      : shouldWarn ? "تنبيه: غيابك عن الجلسات بيأثر على ترتيبك" : "الغياب بيأثر على ترتيبك",
    message,
    data: {
      sessionId: session?._id?.toString?.(),
      totalStrikes,
      cancelCount: coach.liveCancelCount || 0,
      noShowCount: coach.liveNoShowCount || 0,
      warnAfter,
      suspendAt: maxTotal,
    },
  });

  if (settings.maxCoachCancelsTotal > 0 && totalStrikes >= settings.maxCoachCancelsTotal) {
    coach.liveSuspended = true;
    await notify({
      recipientId: process.env.ADMIN_USER_ID,
      type: "live_coach_warning",
      title: "إيقاف مدرب من الجلسات الأونلاين",
      message: "تم إيقاف مدرب تلقائياً من الجلسات الأونلاين لتجاوزه الحد الأقصى للإلغاءات.",
      data: { coachId: coachId.toString() },
    });
  }
  await coach.save();
};


const formatWhen = (date) =>
  new Intl.DateTimeFormat("ar-EG", {
    timeZone: "Africa/Cairo",
    weekday: "long",
    day: "numeric",
    month: "long",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(date));

const formatDay = (date) =>
  new Intl.DateTimeFormat("ar-EG", { timeZone: "UTC", day: "numeric", month: "long" }).format(new Date(date));

/** One notification to the coach for one or several sessions the athlete just booked. */
const notifyCoachBooked = async ({ athleteId, sessions }) => {
  const athlete = await User.findById(athleteId).select("firstName lastName").lean();
  const name = athlete ? displayName(athlete) : "رياضي";
  const sorted = [...sessions].sort((a, b) => new Date(a.startAt) - new Date(b.startAt));
  const message =
    sorted.length === 1
      ? `الرياضي ${name} حجز جلسة أونلاين معك يوم ${formatWhen(sorted[0].startAt)}.`
      : `الرياضي ${name} حجز ${sorted.length} جلسات أونلاين معك: ${sorted
          .map((x) => formatWhen(x.startAt))
          .join("، ")}.`;
  await notify({
    recipientId: sorted[0].coachId,
    senderId: athleteId,
    type: "live_session_booked",
    title: sorted.length === 1 ? "حجز جلسة أونلاين جديدة" : "حجز جلسات أونلاين جديدة",
    message,
    data: {
      sessionIds: sorted.map((x) => x._id.toString()),
      athleteId: String(athleteId),
      startAt: sorted[0].startAt,
    },
  });

  // The admin is told about every booking too.
  const coachName = await nameOf(sorted[0].coachId);
  await notify({
    recipientId: process.env.ADMIN_USER_ID,
    senderId: athleteId,
    type: "live_session_booked",
    title: "حجز جلسة أونلاين",
    message:
      `الرياضي ${name} حجز ${sorted.length === 1 ? "جلسة" : `${sorted.length} جلسات`} أونلاين مع المدرب ${coachName}: ` +
      sorted.map((x) => formatWhen(x.startAt)).join("، ") +
      ".",
    data: {
      sessionIds: sorted.map((x) => x._id.toString()),
      athleteId: String(athleteId),
      coachId: String(sorted[0].coachId),
    },
  });
};

const formatTime = (date) =>
  new Intl.DateTimeFormat("ar-EG", {
    timeZone: "Africa/Cairo",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(date));

/** "Your session starts within an hour" to BOTH the coach and the athlete. */
const notifySessionReminder = async (session) => {
  const [coach, athlete] = await Promise.all([
    User.findById(session.coachId).select("firstName lastName").lean(),
    User.findById(session.athleteId).select("firstName lastName").lean(),
  ]);
  const time = formatTime(session.startAt);
  const data = { sessionId: session._id.toString(), startAt: session.startAt };
  await notify({
    recipientId: session.coachId,
    type: "live_session_reminder",
    title: "جلسة أونلاين خلال ساعة",
    message: `عندك جلسة أونلاين مع الرياضي ${athlete ? displayName(athlete) : ""} الساعة ${time}.`.replace("  ", " "),
    data,
  });
  await notify({
    recipientId: session.athleteId,
    type: "live_session_reminder",
    title: "جلسة أونلاين خلال ساعة",
    message: `عندك جلسة أونلاين مع المدرب ${coach ? displayName(coach) : ""} الساعة ${time}.`.replace("  ", " "),
    data,
  });
};

const minutesText = (n) => (n === 1 ? "دقيقة" : n === 2 ? "دقيقتين" : `${n} دقايق`);

/** "Starts in a few minutes" (and the room is open) to BOTH sides. */
const notifySessionStarting = async (session, settings, now) => {
  const [coach, athlete] = await Promise.all([nameOf(session.coachId), nameOf(session.athleteId)]);
  const minsLeft = Math.max(1, Math.ceil((session.startAt.getTime() - now.getTime()) / MINUTE));
  const opensAt = new Date(session.startAt.getTime() - settings.joinOpensMinutesBefore * MINUTE);
  const roomText =
    now >= opensAt ? "الغرفة مفتوحة، تقدر تدخل الآن." : `الغرفة هتفتح الساعة ${formatTime(opensAt)}.`;
  const title = `جلستك الأونلاين بعد ${minutesText(minsLeft)}`;
  const time = formatTime(session.startAt);
  const data = { sessionId: session._id.toString(), startAt: session.startAt };
  await notify({
    recipientId: session.coachId,
    type: "live_session_starting",
    title,
    message: `جلستك مع الرياضي ${athlete} هتبدأ الساعة ${time}. ${roomText}`,
    data,
  });
  await notify({
    recipientId: session.athleteId,
    type: "live_session_starting",
    title,
    message: `جلستك مع المدرب ${coach} هتبدأ الساعة ${time}. ${roomText}`,
    data,
  });
};

/**
 * 10-minute reminder. Cheap query, so it also runs from the 30-second tick
 * (the 5-minute settlement cycle alone would be too coarse). Claimed atomically
 * so it goes out once even with several instances.
 */
export const sendStartingReminders = async ({ now = new Date(), dryRun = false } = {}) => {
  const due = await LiveSession.find({
    status: "scheduled",
    startingReminderSentAt: null,
    startAt: { $gt: now, $lte: new Date(now.getTime() + STARTING_REMINDER_MINUTES * MINUTE) },
  }).select("_id");
  if (dryRun || !due.length) return dryRun ? due.length : 0;
  const settings = await getLiveSessionSettings();
  let sent = 0;
  for (const { _id } of due) {
    const session = await LiveSession.findOneAndUpdate(
      { _id, status: "scheduled", startingReminderSentAt: null },
      { $set: { startingReminderSentAt: now } },
      { returnDocument: "after" }
    );
    if (!session) continue;
    await notifySessionStarting(session, settings, now);
    sent += 1;
  }
  return sent;
};

/* ------------------------------------------------------------------ */
/* Booking                                                             */
/* ------------------------------------------------------------------ */

export const bookSession = async ({ athleteId, packageId, slotId, now = new Date(), silent = false }) => {
  const settings = await getLiveSessionSettings();

  const pack = await LiveSessionPackage.findOne({
    _id: packageId,
    athleteId,
    deletedAt: null,
  });
  if (!pack) throw new LiveSessionError(404, "PACKAGE_NOT_FOUND", "Package not found");
  if (pack.status !== "active") {
    throw new LiveSessionError(400, "PACKAGE_NOT_ACTIVE", "Package is not active");
  }
  if (pack.bookableUntil && pack.bookableUntil < now) {
    throw new LiveSessionError(400, "PACKAGE_EXPIRED", "Booking period of this package has ended");
  }
  if (pack.remaining <= 0) {
    throw new LiveSessionError(400, "NO_CREDITS", "No sessions left in this package");
  }
  const frozenNow = (pack.freezes || []).find((f) => now >= f.startAt && now < f.endAt);
  if (frozenNow) {
    throw new LiveSessionError(400, "PACKAGE_FROZEN", "This package is frozen", {
      until: frozenNow.endAt,
    });
  }
  const peek = await CoachAvailabilitySlot.findById(slotId).select("startAt").lean();
  // Too close to the start: bookings must be made at least minBookingHoursBefore ahead.
  const earliestStart = new Date(now.getTime() + settings.minBookingHoursBefore * HOUR);
  if (peek && peek.startAt < earliestStart) {
    throw new LiveSessionError(
      400,
      "BOOKING_TOO_LATE",
      `Sessions must be booked at least ${settings.minBookingHoursBefore} hours before they start`,
      { minBookingHoursBefore: settings.minBookingHoursBefore, earliestStart }
    );
  }
  const inFreeze = peek && (pack.freezes || []).find((f) => peek.startAt >= f.startAt && peek.startAt < f.endAt);
  if (inFreeze) {
    throw new LiveSessionError(400, "SLOT_IN_FREEZE", "This hour falls inside the freeze period", {
      freezeStart: inFreeze.startAt,
      freezeEnd: inFreeze.endAt,
    });
  }

  const upcoming = await LiveSession.countDocuments({
    packageId: pack._id,
    status: "scheduled",
    startAt: { $gt: now },
  });
  if (upcoming >= settings.maxUpcomingPerPack) {
    throw new LiveSessionError(
      400,
      "UPCOMING_LIMIT",
      "You already have an upcoming session booked. Finish or cancel it before booking another."
    );
  }

  const coach = await Coach.findOne({ userId: pack.coachId }).lean();
  if (!coach || !coach.liveSessionsEnabled || coach.liveSuspended) {
    throw new LiveSessionError(400, "COACH_NOT_AVAILABLE", "Coach is not available for live sessions");
  }

  const horizon = new Date(now.getTime() + settings.bookingHorizonDays * 24 * HOUR);

  // Atomically claim the slot.
  const slot = await CoachAvailabilitySlot.findOneAndUpdate(
    {
      _id: slotId,
      coachId: pack.coachId,
      status: "open",
      startAt: { $gte: earliestStart, $lte: horizon },
    },
    { $set: { status: "booked" } },
    { returnDocument: "after" }
  );
  if (!slot) {
    throw new LiveSessionError(409, "SLOT_UNAVAILABLE", "This time slot is not available");
  }

  // Atomically consume one credit.
  const updatedPack = await consumeCredit(pack._id, now);
  if (!updatedPack) {
    await CoachAvailabilitySlot.updateOne({ _id: slot._id }, { $set: { status: "open" } });
    throw new LiveSessionError(400, "NO_CREDITS", "No sessions left in this package");
  }
  if (updatedPack.remaining === 0) {
    // Keep status "active" while sessions are scheduled; "exhausted" is set after settlement.
  }

  let session;
  try {
    session = await LiveSession.create({
      packageId: pack._id,
      coachId: pack.coachId,
      athleteId,
      slotId: slot._id,
      startAt: slot.startAt,
      endAt: slot.endAt,
      status: "scheduled",
      roomId: createRoomId(),
      pricePerSession: pack.pricePerSession,
      coachNetPerSession: pack.coachNetPerSession,
      platformFeePerSession: Math.round((pack.pricePerSession - pack.coachNetPerSession) * 100) / 100,
    });
    await CoachAvailabilitySlot.updateOne({ _id: slot._id }, { $set: { sessionId: session._id } });
  } catch (err) {
    await returnCredit(pack._id);
    await CoachAvailabilitySlot.updateOne({ _id: slot._id }, { $set: { status: "open" } });
    throw err;
  }

  if (!silent) await notifyCoachBooked({ athleteId, sessions: [session] });

  return session;
};

/** Undo a booking made seconds ago (used when a batch fails half way). */
const undoBooking = async (session) => {
  await LiveSession.deleteOne({ _id: session._id });
  await CoachAvailabilitySlot.updateOne(
    { _id: session.slotId },
    { $set: { status: "open", sessionId: null } }
  );
  await returnCredit(session.packageId);
};

/**
 * Book several slots in one request. All or nothing: if one fails, the ones
 * already booked in this call are undone. The total of upcoming sessions is
 * still limited by `maxUpcomingPerPack`.
 */
export const bookSessions = async ({ athleteId, packageId, slotIds, now = new Date() }) => {
  const settings = await getLiveSessionSettings();
  const ids = [...new Set((slotIds || []).map(String))];
  if (!ids.length) {
    throw new LiveSessionError(422, "NO_SLOTS", "slotIds must contain at least one slot");
  }
  if (ids.length > settings.maxUpcomingPerPack) {
    throw new LiveSessionError(
      400,
      "UPCOMING_LIMIT",
      `You can book up to ${settings.maxUpcomingPerPack} sessions at a time`,
      { max: settings.maxUpcomingPerPack }
    );
  }
  const created = [];
  try {
    for (const slotId of ids) {
      created.push(await bookSession({ athleteId, packageId, slotId, now, silent: true }));
    }
  } catch (err) {
    for (const session of created.reverse()) await undoBooking(session);
    throw err;
  }
  await notifyCoachBooked({ athleteId, sessions: created });
  return created;
};

/* ------------------------------------------------------------------ */
/* Freeze                                                              */
/* ------------------------------------------------------------------ */

const DAY_MS = 24 * HOUR;
const startOfUtcDay = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** Validates a freeze request and lists the booked sessions it would return. */
const planFreeze = async ({ athleteId, packageId, startDate, now }) => {
  const settings = await getLiveSessionSettings();
  const pack = await LiveSessionPackage.findOne({ _id: packageId, athleteId, deletedAt: null });
  if (!pack) throw new LiveSessionError(404, "PACKAGE_NOT_FOUND", "Package not found");
  if (pack.status !== "active") {
    throw new LiveSessionError(400, "PACKAGE_NOT_ACTIVE", "Only an active package can be frozen");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(startDate || ""))) {
    throw new LiveSessionError(422, "INVALID_START", "startDate must be YYYY-MM-DD");
  }
  const startAt = new Date(`${startDate}T00:00:00.000Z`);
  if (Number.isNaN(startAt.getTime()) || startAt.toISOString().slice(0, 10) !== startDate) {
    throw new LiveSessionError(422, "INVALID_START", "startDate is not a valid date");
  }
  if (startAt < startOfUtcDay(now)) {
    throw new LiveSessionError(400, "INVALID_START", "The freeze cannot start in the past");
  }
  if (pack.bookableUntil && startAt >= pack.bookableUntil) {
    throw new LiveSessionError(400, "START_AFTER_VALIDITY", "The freeze must start before the package ends", {
      bookableUntil: pack.bookableUntil,
    });
  }
  if ((pack.freezes || []).length >= settings.maxFreezesPerPack) {
    throw new LiveSessionError(400, "FREEZE_LIMIT", "This package was already frozen", {
      maxFreezesPerPack: settings.maxFreezesPerPack,
    });
  }
  const endAt = new Date(startAt.getTime() + settings.freezeDays * DAY_MS);
  const sessions = await LiveSession.find({
    packageId: pack._id,
    status: "scheduled",
    startAt: { $gt: now, $gte: startAt, $lt: endAt },
  })
    .sort({ startAt: 1 })
    .select("startAt endAt coachId slotId");
  return { pack, settings, startAt, endAt, sessions };
};

export const previewFreeze = async ({ athleteId, packageId, startDate, now = new Date() }) => {
  const { pack, settings, startAt, endAt, sessions } = await planFreeze({ athleteId, packageId, startDate, now });
  return {
    freezeDays: settings.freezeDays,
    startAt,
    endAt,
    sessionsToReturn: sessions.map((x) => ({ id: x._id, startAt: x.startAt, endAt: x.endAt })),
    remainingAfter: Math.min(pack.sessions, pack.remaining + sessions.length),
    bookableUntilAfter: new Date((pack.bookableUntil || now).getTime() + settings.freezeDays * DAY_MS),
  };
};

/**
 * Athlete freezes his package for `freezeDays` (7) days from `startDate`.
 * Sessions already booked inside the window go back to his balance (no fee, no
 * strike for the coach). The athlete must acknowledge that first.
 */
export const freezePackage = async ({ athleteId, packageId, startDate, acknowledgeSessions = false, now = new Date() }) => {
  const { pack, settings, startAt, endAt, sessions } = await planFreeze({ athleteId, packageId, startDate, now });

  if (sessions.length && acknowledgeSessions !== true) {
    throw new LiveSessionError(
      409,
      "SESSIONS_WILL_BE_RETURNED",
      "Booked sessions in this period will be cancelled and returned to your balance. Confirm to continue.",
      { sessionsToReturn: sessions.map((x) => ({ id: x._id, startAt: x.startAt, endAt: x.endAt })) }
    );
  }

  const returned = [];
  for (const candidate of sessions) {
    const claimed = await LiveSession.findOneAndUpdate(
      { _id: candidate._id, status: "scheduled" },
      {
        $set: {
          status: "cancelled_by_freeze",
          settlement: "to_athlete",
          coachAmount: 0,
          cancelledBy: athleteId,
          cancelledAt: now,
          cancelReason: "package_freeze",
          settledAt: now,
        },
      },
      { returnDocument: "after" }
    );
    if (!claimed) continue;
    await returnCredit(claimed.packageId);
    await CoachAvailabilitySlot.updateOne(
      { _id: claimed.slotId },
      { $set: { status: "open", sessionId: null } }
    );
    returned.push(claimed);
    await notify({
      recipientId: claimed.coachId,
      senderId: athleteId,
      type: "live_session_cancelled",
      title: "تم إلغاء جلسة أونلاين",
      message: `الرياضي جمّد باقته، فتم إلغاء جلسة ${formatWhen(claimed.startAt)}.`,
      data: { sessionId: claimed._id.toString(), reason: "package_freeze" },
    });
  }

  const fresh = await LiveSessionPackage.findById(pack._id);
  fresh.freezes.push({ startAt, endAt, requestedAt: now, returnedSessionIds: returned.map((x) => x._id) });
  fresh.bookableUntil = new Date((fresh.bookableUntil || now).getTime() + settings.freezeDays * DAY_MS);
  await fresh.save();

  const lastDay = new Date(endAt.getTime() - 1);
  await notify({
    recipientId: athleteId,
    type: "live_package_frozen",
    title: "تم تجميد باقة الجلسات الأونلاين",
    message:
      `تم تجميد باقتك من ${formatDay(startAt)} إلى ${formatDay(lastDay)}.` +
      (returned.length
        ? ` الجلسات المحجوزة في هذه الفترة (${returned.length}) رجعت إلى رصيدك أولاً، ويمكنك حجزها من جديد بعد التجميد.`
        : "") +
      ` وتمت إضافة ${settings.freezeDays} أيام إلى مدة باقتك.`,
    data: { packageId: fresh._id.toString(), returned: returned.length },
  });

  return { pack: fresh, returned, startAt, endAt };
};

/**
 * Pushes a package's booking deadline `days` later (atomic). The count starts
 * from the later of the old deadline and now, so the days are never lost when
 * the deadline has already passed; an expired pack comes back to life.
 */
const extendPackage = async (packageId, days, now = new Date()) => {
  if (!(days > 0)) return null;
  return LiveSessionPackage.findOneAndUpdate(
    { _id: packageId, bookableUntil: { $ne: null }, status: { $in: ["active", "expired", "exhausted"] } },
    [
      {
        $set: {
          bookableUntil: { $add: [{ $max: ["$bookableUntil", now] }, days * DAY_MS] },
          status: { $cond: [{ $eq: ["$status", "expired"] }, "active", "$status"] },
        },
      },
    ],
    { returnDocument: "after", updatePipeline: true }
  );
};

const daysText = (days) => (days === 2 ? "يومين" : `${days} أيام`);

/* ------------------------------------------------------------------ */
/* Cancellation                                                        */
/* ------------------------------------------------------------------ */

const loadCancellable = async (sessionId) => {
  const session = await LiveSession.findById(sessionId);
  if (!session) throw new LiveSessionError(404, "SESSION_NOT_FOUND", "Session not found");
  if (session.status !== "scheduled") {
    throw new LiveSessionError(400, "NOT_CANCELLABLE", "This session can no longer be cancelled");
  }
  return session;
};

export const cancelSession = async ({ sessionId, userId, role, reason = null, now = new Date() }) => {
  const settings = await getLiveSessionSettings();
  const session = await loadCancellable(sessionId);

  const isCoach = role === "coach" && String(session.coachId) === String(userId);
  const isAthlete = role === "athlete" && String(session.athleteId) === String(userId);
  const isAdmin = role === "admin";
  if (!isCoach && !isAthlete && !isAdmin) {
    throw new LiveSessionError(403, "FORBIDDEN", "Not allowed");
  }
  if (!isAdmin && session.startAt <= now) {
    throw new LiveSessionError(400, "ALREADY_STARTED", "The session has already started");
  }

  session.cancelledBy = userId;
  session.cancelledAt = now;
  session.cancelReason = reason;
  session.settledAt = now;

  let reopenSlot = false;
  let removeSlot = false;
  let coachStrike = false;

  if (isCoach || isAdmin) {
    session.status = isAdmin ? "cancelled_by_admin" : "cancelled_by_coach";
    session.settlement = "to_athlete";
    session.coachAmount = 0;
    removeSlot = true; // the coach cancelled this hour, do not re-offer it
    coachStrike = isCoach;
  } else {
    const { settlement } = athleteCancelOutcome(session.startAt, now, settings);
    session.status = "cancelled_by_athlete";
    session.settlement = settlement;
    session.coachAmount = coachAmountFor(session, settlement, settings);
    reopenSlot = settlement === "to_athlete";
  }

  await session.save();

  if (session.settlement === "to_athlete") await returnCredit(session.packageId);
  if (reopenSlot) {
    await CoachAvailabilitySlot.updateOne(
      { _id: session.slotId },
      { $set: { status: "open", sessionId: null } }
    );
  }
  if (removeSlot) await CoachAvailabilitySlot.deleteOne({ _id: session.slotId });

  if (coachStrike) {
    await applyCoachStrike({
      coachId: session.coachId,
      kind: "cancel",
      packageId: session.packageId,
      settings,
      session,
    });
  }

  if (isCoach) {
    // The coach cancelled: the athlete loses nothing, and his package is
    // extended so he has time to use the credit that came back.
    const days = settings.coachCancelExtensionDays;
    const pack = await extendPackage(session.packageId, days, now);
    const extended = !!pack;
    const [coachName, athleteName] = await Promise.all([nameOf(session.coachId), nameOf(session.athleteId)]);
    await notify({
      recipientId: process.env.ADMIN_USER_ID,
      senderId: userId,
      type: "live_session_cancelled",
      title: "مدرب ألغى جلسة أونلاين",
      message:
        `المدرب ${coachName} ألغى جلسة ${formatWhen(session.startAt)} مع الرياضي ${athleteName}.` +
        (reason ? ` السبب: ${reason}` : ""),
      data: { sessionId: session._id.toString(), cancelledBy: "coach", coachId: String(session.coachId) },
    });
    await notify({
      recipientId: session.athleteId,
      senderId: userId,
      type: "live_session_cancelled",
      title: "المدرب ألغى جلستك الأونلاين",
      message:
        `المدرب ${coachName} ألغى جلسة ${formatWhen(session.startAt)} وتمت إعادتها إلى رصيدك.` +
        (reason ? ` السبب: ${reason}.` : "") +
        (extended
          ? ` وتم تمديد باقتك ${daysText(days)} لتحجز بدلاً منها (حتى ${formatDay(pack.bookableUntil)}).`
          : ""),
      data: {
        sessionId: session._id.toString(),
        settlement: session.settlement,
        extendedDays: extended ? days : 0,
        bookableUntil: pack?.bookableUntil || null,
      },
    });
    session.extension = extended ? { days, bookableUntil: pack.bookableUntil } : null;
    return session;
  }

  const when = formatWhen(session.startAt);
  const reasonText = reason ? ` السبب: ${reason}.` : "";
  const data = {
    sessionId: session._id.toString(),
    settlement: session.settlement,
    cancelledBy: isAdmin ? "admin" : "athlete",
  };

  if (isAthlete) {
    // The coach must know WHO cancelled and what it means for his money.
    const athleteName = await nameOf(session.athleteId);
    const moneyText = {
      to_athlete: "رجعت الجلسة لرصيد الرياضي وتم فتح الميعاد للحجز من جديد.",
      split: `الإلغاء جه متأخر، فهتستحق جزء من مستحقات الجلسة.`,
      to_coach: `الإلغاء جه قبل الجلسة بوقت قصير، فهتستحق مستحقات الجلسة كاملة.`,
    }[session.settlement];
    await notify({
      recipientId: session.coachId,
      senderId: userId,
      type: "live_session_cancelled",
      title: "الرياضي ألغى جلسة أونلاين",
      message: `الرياضي ${athleteName} ألغى جلسة ${when}.${reasonText} ${moneyText || ""}`.trim(),
      data,
    });
    return session;
  }

  // Cancelled by the admin: BOTH sides are told (before only the athlete was).
  const [coachName, athleteName] = await Promise.all([nameOf(session.coachId), nameOf(session.athleteId)]);
  await notify({
    recipientId: session.athleteId,
    senderId: userId,
    type: "live_session_cancelled",
    title: "الإدارة ألغت جلستك الأونلاين",
    message: `الإدارة ألغت جلسة ${when} مع المدرب ${coachName}.${reasonText} تمت إعادة الجلسة إلى رصيدك.`,
    data,
  });
  await notify({
    recipientId: session.coachId,
    senderId: userId,
    type: "live_session_cancelled",
    title: "الإدارة ألغت جلسة أونلاين",
    message: `الإدارة ألغت جلسة ${when} مع الرياضي ${athleteName}.${reasonText}`,
    data,
  });

  return session;
};

/* ------------------------------------------------------------------ */
/* Join / leave                                                        */
/* ------------------------------------------------------------------ */

const partyOf = (session, userId) => {
  if (String(session.coachId) === String(userId)) return "coach";
  if (String(session.athleteId) === String(userId)) return "athlete";
  return null;
};

export const joinSession = async ({ sessionId, userId, displayName, now = new Date() }) => {
  const settings = await getLiveSessionSettings();
  const session = await LiveSession.findById(sessionId);
  if (!session) throw new LiveSessionError(404, "SESSION_NOT_FOUND", "Session not found");
  const party = partyOf(session, userId);
  if (!party) throw new LiveSessionError(403, "FORBIDDEN", "Not allowed");
  if (!["scheduled", "in_progress"].includes(session.status)) {
    throw new LiveSessionError(400, "NOT_JOINABLE", "This session is not open");
  }
  const opensAt = new Date(session.startAt.getTime() - settings.joinOpensMinutesBefore * MINUTE);
  if (now < opensAt) {
    throw new LiveSessionError(400, "TOO_EARLY", "The session has not opened yet", { opensAt });
  }
  if (now >= session.endAt) {
    throw new LiveSessionError(400, "SESSION_ENDED", "The session time has ended");
  }

  const firstField = party === "coach" ? "coachJoinedAt" : "athleteJoinedAt";
  const currentField = party === "coach" ? "coachCurrentJoinAt" : "athleteCurrentJoinAt";
  const firstJoin = !session[firstField];
  const wasOut = !session[currentField];
  if (firstJoin) session[firstField] = now;
  if (!session[currentField]) session[currentField] = now;
  if (session.status === "scheduled") session.status = "in_progress";
  await session.save();

  // First entry and a return after a drop each tell the other side (different text).
  const other = party === "coach" ? session.athleteId : session.coachId;
  const who = party === "coach" ? "المدرب" : "الرياضي";
  const whoName = displayName ? `${who} ${displayName}` : who;
  if (firstJoin) {
    await notify({
      recipientId: other,
      senderId: userId,
      type: "live_session_joined",
      title: `${who} دخل الجلسة`,
      message: `${whoName} دخل الجلسة الآن.`,
      data: { sessionId: session._id.toString() },
    });
  } else if (wasOut) {
    await notify({
      recipientId: other,
      senderId: userId,
      type: "live_session_rejoined",
      title: `${who} رجع للجلسة`,
      message: `${whoName} رجع للجلسة بعد انقطاع.`,
      data: { sessionId: session._id.toString() },
    });
  }

  return {
    session,
    join: await buildJoinPayload({
      roomId: session.roomId,
      userId,
      displayName,
      isCoach: party === "coach",
      coachId: session.coachId,
      athleteId: session.athleteId,
      endAt: session.endAt,
    }),
  };
};

export const leaveSession = async ({ sessionId, userId, now = new Date() }) => {
  const session = await LiveSession.findById(sessionId);
  if (!session) throw new LiveSessionError(404, "SESSION_NOT_FOUND", "Session not found");
  const party = partyOf(session, userId);
  if (!party) throw new LiveSessionError(403, "FORBIDDEN", "Not allowed");

  const currentField = party === "coach" ? "coachCurrentJoinAt" : "athleteCurrentJoinAt";
  const minutesField = party === "coach" ? "coachMinutes" : "athleteMinutes";
  if (session[currentField]) {
    const until = now < session.endAt ? now : session.endAt;
    session[minutesField] += minutesBetween(session[currentField], until);
    session[currentField] = null;
    await session.save();
  }
  return session;
};

/* ------------------------------------------------------------------ */
/* Settlement (cron)                                                   */
/* ------------------------------------------------------------------ */

export const finalizeSession = async (session, now = new Date(), settingsArg = null) => {
  const settings = settingsArg || (await getLiveSessionSettings());

  const coachMinutes = presenceMinutes(
    session.coachMinutes,
    session.coachCurrentJoinAt,
    session.endAt,
    now
  );
  const athleteMinutes = presenceMinutes(
    session.athleteMinutes,
    session.athleteCurrentJoinAt,
    session.endAt,
    now
  );

  const outcome = decideOutcome(
    { coachMinutes, athleteMinutes, athleteJoined: Boolean(session.athleteJoinedAt) },
    settings
  );

  session.coachMinutes = coachMinutes;
  session.athleteMinutes = athleteMinutes;
  session.coachCurrentJoinAt = null;
  session.athleteCurrentJoinAt = null;
  session.status = outcome.status;
  session.settlement = outcome.settlement;
  session.coachAmount = coachAmountFor(session, outcome.settlement, settings);
  session.settledAt = now;
  session.settlingAt = null;
  await session.save();

  if (outcome.settlement === "to_athlete") await returnCredit(session.packageId);

  // Close the pack when every credit is used and nothing is pending.
  const pack = await LiveSessionPackage.findById(session.packageId);
  if (pack && pack.status === "active" && pack.remaining === 0) {
    const pending = await LiveSession.countDocuments({
      packageId: pack._id,
      status: { $in: ["scheduled", "in_progress"] },
    });
    if (pending === 0) {
      pack.status = "exhausted";
      await pack.save();
    }
  }

  // A coach who does not show up costs the athlete nothing and extends his package.
  let extension = null;
  if (session.status === "no_show_coach" && settings.coachCancelExtensionDays > 0) {
    extension = await extendPackage(session.packageId, settings.coachCancelExtensionDays, now);
  }

  const data = {
    sessionId: session._id.toString(),
    status: session.status,
    extendedDays: extension ? settings.coachCancelExtensionDays : 0,
    bookableUntil: extension?.bookableUntil || null,
  };
  // Each side gets its own text: who was missing, and what it means for the
  // credit (athlete) or the money (coach). "Counted" always means the credit
  // is used up; only no_show_coach gives it back.
  const [coachName, athleteName] = await Promise.all([nameOf(session.coachId), nameOf(session.athleteId)]);
  const when = formatWhen(session.startAt);
  const extText = extension
    ? ` وتم تمديد باقتك ${daysText(settings.coachCancelExtensionDays)} لتحجز بدلاً منها (حتى ${formatDay(extension.bookableUntil)}).`
    : "";
  const texts = {
    completed: {
      athlete: ["انتهت الجلسة الأونلاين", `انتهت جلستك مع المدرب ${coachName} (${when}) وتم احتسابها من رصيدك.`],
      coach: ["تم احتساب جلستك الأونلاين", `تم احتساب جلستك مع الرياضي ${athleteName} (${when}).`],
    },
    no_show_athlete: {
      athlete: ["لم تحضر الجلسة", `لم تحضر جلستك مع المدرب ${coachName} (${when})، فتم احتسابها من رصيدك.`],
      coach: ["الرياضي لم يحضر الجلسة", `الرياضي ${athleteName} لم يحضر جلسة ${when}، وتم احتسابها لك.`],
    },
    no_show_coach: {
      athlete: ["المدرب لم يحضر الجلسة", `المدرب ${coachName} لم يحضر جلسة ${when}. تمت إعادة الجلسة إلى رصيدك.${extText}`],
      coach: ["تم تسجيل غياب عليك", `لم تحضر جلسة ${when} مع الرياضي ${athleteName}، فتم تسجيل غياب عليك ولا مستحقات عن هذه الجلسة.`],
    },
    no_show_both: {
      athlete: ["لم تُعقد الجلسة", `لم يحضر أي من الطرفين جلسة ${when}، وتم احتسابها من رصيدك.`],
      coach: ["لم تُعقد الجلسة", `لم يحضر أي منكما جلسة ${when} مع الرياضي ${athleteName}، ولا مستحقات عن هذه الجلسة.`],
    },
  }[session.status];

  if (texts) {
    const type = session.status === "completed" ? "live_session_completed" : "live_session_no_show";
    await notify({
      recipientId: session.athleteId,
      type,
      title: texts.athlete[0],
      message: texts.athlete[1],
      data,
    });
    await notify({
      recipientId: session.coachId,
      type,
      title: texts.coach[0],
      message: texts.coach[1],
      data,
    });
  }
  // The coach is told the result first, then the warning about its effect on ranking.
  if (outcome.coachStrike) {
    await applyCoachStrike({
      coachId: session.coachId,
      kind: "noshow",
      packageId: session.packageId,
      settings,
      session,
    });
  }

  if (session.status === "no_show_coach") {
    await notify({
      recipientId: process.env.ADMIN_USER_ID,
      type: "live_session_no_show",
      title: "مدرب غاب عن جلسة أونلاين",
      message: `المدرب ${coachName} غاب عن جلسة ${when} مع الرياضي ${athleteName}.`,
      data: { ...data, coachId: String(session.coachId) },
    });
  }
  return session;
};

/**
 * Sessions whose time is over but may still have people inside the call:
 * end the call for everyone. Idempotent, so it is safe to run often and from
 * several instances.
 */
export const endOverdueCalls = async (now = new Date()) => {
  const overdue = await LiveSession.find({
    endAt: { $lte: now },
    status: { $in: ["in_progress", "settling"] },
  }).select("roomId coachId athleteId coachCurrentJoinAt athleteCurrentJoinAt autoEndedAt");
  for (const s of overdue) {
    // Whoever is still inside is told once that the call was ended.
    const inside = [];
    if (s.coachCurrentJoinAt) inside.push(s.coachId);
    if (s.athleteCurrentJoinAt) inside.push(s.athleteId);
    if (inside.length && !s.autoEndedAt) {
      const claimed = await LiveSession.findOneAndUpdate(
        { _id: s._id, autoEndedAt: null },
        { $set: { autoEndedAt: now } }
      );
      if (claimed) {
        for (const recipientId of inside) {
          await notify({
            recipientId,
            type: "live_session_ended",
            title: "انتهى وقت الجلسة",
            message: "انتهى وقت جلستك الأونلاين وتم إنهاء المكالمة تلقائياً.",
            data: { sessionId: s._id.toString() },
          });
        }
      }
    }
    await endCall(s.roomId);
  }
  return overdue.length;
};

export const runSettlementCycle = async ({ now = new Date(), dryRun = false } = {}) => {
  const settings = await getLiveSessionSettings();
  const summary = { finalized: 0, reminded: 0, starting: 0, packsExpired: 0 };

  // Each session is claimed atomically (status -> "settling"), so two runs at the
  // same time (several instances, cron + in-process) can never settle it twice.
  // A claim left behind by a crashed run is retried after STALE_CLAIM_MS.
  const staleBefore = new Date(now.getTime() - STALE_CLAIM_MS);
  if (!dryRun) await endOverdueCalls(now);

  const candidates = await LiveSession.find({
    endAt: { $lte: now },
    $or: [
      { status: { $in: ["scheduled", "in_progress"] } },
      { status: "settling", settlingAt: { $lte: staleBefore } },
    ],
  }).select("_id status settlingAt");
  for (const candidate of candidates) {
    if (dryRun) {
      summary.finalized += 1;
      continue;
    }
    const claimed = await LiveSession.findOneAndUpdate(
      {
        _id: candidate._id,
        status: candidate.status,
        settlingAt: candidate.settlingAt ?? null,
      },
      { $set: { status: "settling", settlingAt: now } },
      { returnDocument: "after" }
    );
    if (!claimed) continue; // another run took it
    try {
      await finalizeSession(claimed, now, settings);
      summary.finalized += 1;
    } catch (err) {
      console.error("[liveSession] finalize failed", claimed._id, err?.message);
    }
  }

  // Reminders: sessions starting within the next hour (claimed so they go out once).
  const soon = await LiveSession.find({
    status: "scheduled",
    reminderSentAt: null,
    // Inside the last 10 minutes the "starting" reminder replaces this one.
    startAt: {
      $gt: new Date(now.getTime() + STARTING_REMINDER_MINUTES * MINUTE),
      $lte: new Date(now.getTime() + HOUR),
    },
  }).select("_id");
  for (const { _id } of soon) {
    if (dryRun) {
      summary.reminded += 1;
      continue;
    }
    const session = await LiveSession.findOneAndUpdate(
      { _id, status: "scheduled", reminderSentAt: null },
      { $set: { reminderSentAt: now } },
      { returnDocument: "after" }
    );
    if (!session) continue;
    await notifySessionReminder(session);
    summary.reminded += 1;
  }

  // 10-minute "starting" reminder (also runs from the faster tick).
  summary.starting = await sendStartingReminders({ now, dryRun });

  // Packs whose booking window ended.
  const expiredFilter = { status: "active", bookableUntil: { $lt: now } };
  const expiring = await LiveSessionPackage.find(expiredFilter).select("_id");
  for (const pack of expiring) {
    const pending = await LiveSession.countDocuments({
      packageId: pack._id,
      status: { $in: ["scheduled", "in_progress"] },
    });
    if (pending === 0) {
      if (!dryRun) await LiveSessionPackage.updateOne({ _id: pack._id }, { $set: { status: "expired" } });
      summary.packsExpired += 1;
    }
  }

  return summary;
};

/* ------------------------------------------------------------------ */
/* Admin credit restore                                                */
/* ------------------------------------------------------------------ */

export const restoreCredit = async ({ sessionId, adminId, now = new Date() }) => {
  const session = await LiveSession.findById(sessionId);
  if (!session) throw new LiveSessionError(404, "SESSION_NOT_FOUND", "Session not found");
  if (!["to_coach", "to_platform", "split"].includes(session.settlement)) {
    throw new LiveSessionError(400, "NOTHING_TO_RESTORE", "This session has no consumed credit to restore");
  }
  if (session.payoutId) {
    throw new LiveSessionError(409, "ALREADY_PAID_OUT", "The coach share was already included in a payout");
  }
  session.settlement = "to_athlete";
  session.coachAmount = 0;
  session.settledAt = now;
  session.restoredAt = now;
  session.restoredBy = adminId;
  await session.save();
  await returnCredit(session.packageId);

  await notify({
    recipientId: session.athleteId,
    senderId: adminId,
    type: "live_credit_restored",
    title: "تمت إعادة جلسة إلى رصيدك",
    message: "تمت إعادة جلسة أونلاين إلى رصيدك.",
    data: { sessionId: session._id.toString() },
  });
  return session;
};

/* ------------------------------------------------------------------ */
/* Screenshot / recording attempts                                     */
/* ------------------------------------------------------------------ */

export const recordCaptureAttempt = async ({ sessionId, userId, type = "other" }) => {
  const session = await LiveSession.findById(sessionId);
  if (!session) throw new LiveSessionError(404, "SESSION_NOT_FOUND", "Session not found");
  if (!partyOf(session, userId)) throw new LiveSessionError(403, "FORBIDDEN", "Not allowed");
  const allowed = ["screenshot", "screen_recording", "other"];
  session.captureAttempts.push({ userId, type: allowed.includes(type) ? type : "other", at: new Date() });
  await session.save();
  await notify({
    recipientId: process.env.ADMIN_USER_ID,
    senderId: userId,
    type: "live_capture_attempt",
    title: "محاولة تصوير جلسة أونلاين",
    message: "تم رصد محاولة تصوير شاشة أو تسجيل أثناء جلسة أونلاين.",
    data: { sessionId: session._id.toString(), userId: String(userId), type },
  });
  return session;
};

/* ------------------------------------------------------------------ */
/* Pack conversion                                                     */
/* ------------------------------------------------------------------ */

/**
 * Value of what is left in a pack: remaining credits * price paid per session.
 * No cash refund; it is only used as a discount on a new pack.
 */
export const packRemainingValue = (pack) =>
  Math.round(pack.remaining * pack.pricePerSession * 100) / 100;

export const isObjectId = (v) => mongoose.Types.ObjectId.isValid(v);

/* ------------------------------------------------------------------ */
/* In-process scheduler                                                */
/* ------------------------------------------------------------------ */

let schedulerTimer = null;
let cycleRunning = false;

/**
 * Runs the settlement cycle inside the API process, so no separate Railway
 * cron service is needed. Safe with several instances (sessions are claimed
 * atomically). Disable with LIVE_SETTLE_ENABLED=false.
 */
export const startLiveSessionScheduler = ({ intervalMs } = {}) => {
  if (schedulerTimer || process.env.LIVE_SETTLE_ENABLED === "false") return false;
  const every = intervalMs || Number(process.env.LIVE_SETTLE_INTERVAL_MS) || 5 * MINUTE;
  const tick = async () => {
    if (cycleRunning) return;
    cycleRunning = true;
    try {
      const summary = await runSettlementCycle();
      if (summary.finalized || summary.reminded || summary.starting || summary.packsExpired) {
        console.log("[liveSession] settlement", JSON.stringify(summary));
      }
    } catch (err) {
      console.error("[liveSession] settlement cycle failed", err?.message);
    } finally {
      cycleRunning = false;
    }
  };
  schedulerTimer = setInterval(tick, every);
  schedulerTimer.unref?.();
  // Every 30s (cheap queries): kick people out right when the session time is
  // over, and send the 10-minute "starting" reminder on time.
  let endingCalls = false;
  const endTick = async () => {
    if (endingCalls) return;
    endingCalls = true;
    try {
      await endOverdueCalls();
      await sendStartingReminders();
    } catch (err) {
      console.error("[liveSession] fast tick failed", err?.message);
    } finally {
      endingCalls = false;
    }
  };
  setInterval(endTick, Number(process.env.LIVE_END_CALL_INTERVAL_MS) || 30 * 1000).unref?.();
  // "Your plan ends in a week" reminders (subscriptions + live packages), hourly.
  const renewals = async () => {
    try {
      await sendRenewalReminders();
    } catch (err) {
      console.error("[renewalReminder] failed", err?.message);
    }
  };
  setInterval(renewals, 60 * MINUTE).unref?.();
  setTimeout(renewals, 45 * 1000).unref?.();
  // Daily motivational pushes for athletes without a subscription / not onboarded.
  // Checked every 15 min; each athlete is sent once a day, at their own hour
  // (the 20h de-dup inside the service makes repeated checks harmless).
  // Disable with ENGAGEMENT_NUDGES_ENABLED=false.
  if (process.env.ENGAGEMENT_NUDGES_ENABLED !== "false") {
    let nudging = false;
    const nudges = async () => {
      if (nudging) return;
      nudging = true;
      try {
        await sendEngagementNudges();
      } catch (err) {
        console.error("[engagementNudges] failed", err?.message);
      } finally {
        nudging = false;
      }
    };
    setInterval(nudges, 15 * MINUTE).unref?.();
    setTimeout(nudges, 60 * 1000).unref?.();
  }
  setTimeout(tick, 15 * 1000).unref?.(); // catch up shortly after a restart
  return true;
};
