import { Schema, model } from "mongoose";

export const LIVE_SESSION_DEFAULTS = {
  platformMarkupPct: 50,
  refundWindowHours: 12,
  coachShareWindowHours: 6,
  bookingHorizonDays: 14,
  // The athlete can only book a session that starts at least this many hours from now.
  minBookingHoursBefore: 3,
  packValidityDays: 30,
  // Coach waiting alone (athlete never came): this many minutes earns the session.
  noShowMinutes: 15,
  // The athlete did join: the coach must stay at least this long.
  coachMinutesWhenAthleteJoined: 30,
  completeMinutes: 30,
  sessionMinutes: 60,
  maxCoachCancelsPerPack8: 2,
  maxCoachCancelsPerPack12: 3,
  maxCoachCancelsTotal: 7,
  coachWarnAfterCancels: 2,
  maxUpcomingPerPack: 3,
  joinOpensMinutesBefore: 10,
  // Athlete cancels between the two windows: coach keeps this % of his share.
  lateSplitCoachPct: 75,
  freezeDays: 7,
  // The coach cancels a session or does not show up: the athlete's package is
  // extended by this many days.
  coachCancelExtensionDays: 2,
  maxFreezesPerPack: 1,
};

const n = (key, min = 0) => ({ type: Number, default: LIVE_SESSION_DEFAULTS[key], min });

// Singleton: one document holds every tunable rule of the live-session feature.
const liveSessionSettingsSchema = new Schema(
  {
    platformMarkupPct: n("platformMarkupPct"),
    // Athlete cancels earlier than this many hours before start -> credit back.
    refundWindowHours: n("refundWindowHours"),
    // Athlete cancels later than this (but inside the refund window) -> split
    // (lateSplitCoachPct of the coach share to the coach, the rest to the app).
    // Cancels inside this window, or no-show -> coach.
    coachShareWindowHours: n("coachShareWindowHours"),
    bookingHorizonDays: n("bookingHorizonDays", 1),
    minBookingHoursBefore: n("minBookingHoursBefore", 0),
    packValidityDays: n("packValidityDays", 1),
    noShowMinutes: n("noShowMinutes", 1),
    coachMinutesWhenAthleteJoined: n("coachMinutesWhenAthleteJoined", 1),
    completeMinutes: n("completeMinutes", 1),
    sessionMinutes: n("sessionMinutes", 15),
    maxCoachCancelsPerPack8: n("maxCoachCancelsPerPack8", 0),
    maxCoachCancelsPerPack12: n("maxCoachCancelsPerPack12", 0),
    maxCoachCancelsTotal: n("maxCoachCancelsTotal", 0),
    coachWarnAfterCancels: n("coachWarnAfterCancels", 1),
    maxUpcomingPerPack: n("maxUpcomingPerPack", 1),
    joinOpensMinutesBefore: n("joinOpensMinutesBefore", 0),
    freezeDays: n("freezeDays", 1),
    coachCancelExtensionDays: n("coachCancelExtensionDays", 0),
    maxFreezesPerPack: n("maxFreezesPerPack", 0),
    lateSplitCoachPct: { type: Number, default: LIVE_SESSION_DEFAULTS.lateSplitCoachPct, min: 0, max: 100 },
  },
  { timestamps: true }
);

const LiveSessionSettings = model("LiveSessionSettings", liveSessionSettingsSchema);

export const getLiveSessionSettings = async () => {
  const doc = await LiveSessionSettings.findOne().lean();
  return { ...LIVE_SESSION_DEFAULTS, ...(doc || {}) };
};

export default LiveSessionSettings;
