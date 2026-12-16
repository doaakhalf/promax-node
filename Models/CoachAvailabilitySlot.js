import { Schema, model } from "mongoose";

// One bookable hour in a coach's live-session calendar.
const slotSchema = new Schema(
  {
    coachId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    startAt: { type: Date, required: true },
    endAt: { type: Date, required: true },
    status: { type: String, enum: ["open", "booked"], default: "open" },
    // Start of the (UTC) week the coach published this slot for.
    weekStart: { type: Date, required: true },
    sessionId: { type: Schema.Types.ObjectId, ref: "LiveSession", default: null },
  },
  { timestamps: true }
);

slotSchema.index({ coachId: 1, startAt: 1 }, { unique: true });
slotSchema.index({ coachId: 1, status: 1, startAt: 1 });

export default model("CoachAvailabilitySlot", slotSchema);
