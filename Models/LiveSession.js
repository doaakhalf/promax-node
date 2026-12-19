import { Schema, model } from "mongoose";

export const LIVE_SESSION_STATUSES = [
  "scheduled",
  "in_progress",
  // Transitional lock while a settlement run is finalizing the session.
  "settling",
  "completed",
  "cancelled_by_athlete",
  "cancelled_by_coach",
  "cancelled_by_admin",
  "cancelled_by_freeze",
  "no_show_athlete",
  "no_show_coach",
  "no_show_both",
];

// Where the money of a finished/cancelled session ended up.
export const LIVE_SETTLEMENTS = ["to_athlete", "to_coach", "to_platform", "split"];

const captureAttemptSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    at: { type: Date, default: Date.now },
    type: { type: String, enum: ["screenshot", "screen_recording", "other"], default: "other" },
  },
  { _id: false }
);

const liveSessionSchema = new Schema(
  {
    packageId: { type: Schema.Types.ObjectId, ref: "LiveSessionPackage", required: true, index: true },
    coachId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    athleteId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    slotId: { type: Schema.Types.ObjectId, ref: "CoachAvailabilitySlot", required: true },

    startAt: { type: Date, required: true, index: true },
    endAt: { type: Date, required: true },
    status: { type: String, enum: LIVE_SESSION_STATUSES, default: "scheduled", index: true },

    roomId: { type: String, required: true },
    coachJoinedAt: { type: Date, default: null },
    athleteJoinedAt: { type: Date, default: null },
    // Start of the interval the participant is in the room right now (null when out).
    coachCurrentJoinAt: { type: Date, default: null },
    athleteCurrentJoinAt: { type: Date, default: null },
    // Accumulated minutes inside the room (closed intervals only; see finalize).
    coachMinutes: { type: Number, default: 0 },
    athleteMinutes: { type: Number, default: 0 },

    cancelledBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    cancelledAt: { type: Date, default: null },
    cancelReason: { type: String, default: null },
    // Set when an admin gave the credit back after the session was settled.
    restoredAt: { type: Date, default: null },
    restoredBy: { type: Schema.Types.ObjectId, ref: "User", default: null },

    // Money snapshot copied from the pack so later pack edits never change it.
    pricePerSession: { type: Number, required: true },
    coachNetPerSession: { type: Number, required: true },
    platformFeePerSession: { type: Number, required: true },

    settlement: { type: String, enum: [...LIVE_SETTLEMENTS, null], default: null },
    settledAt: { type: Date, default: null },
    // What the coach earns from this session (set when it is settled).
    // null on old rows: they fall back to coachNetPerSession.
    coachAmount: { type: Number, default: null },
    // Set once a payout line item was produced for the coach share.
    payoutId: { type: Schema.Types.ObjectId, ref: "CoachPayout", default: null },
    reminderSentAt: { type: Date, default: null },
    // "Starts in 10 minutes" reminder (separate from the 1-hour one).
    startingReminderSentAt: { type: Date, default: null },
    // Set once people still inside were told the call was ended at the session end.
    autoEndedAt: { type: Date, default: null },
    settlingAt: { type: Date, default: null },

    // Exercises for this session. Each entry is a frozen copy of the coach's
    // workout (same shape as calendar workoutSnapshot), so later edits or
    // deletes of the original never change what the athlete sees.
    workouts: { type: [Schema.Types.Mixed], default: [] },
    coachNotes: { type: String, default: null },

    captureAttempts: { type: [captureAttemptSchema], default: [] },
  },
  { timestamps: true }
);

liveSessionSchema.index({ status: 1, startAt: 1 });
liveSessionSchema.index({ settlement: 1, payoutId: 1, coachId: 1 });

export default model("LiveSession", liveSessionSchema);
