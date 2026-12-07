import { Schema, model } from "mongoose";

/** Money an admin already sent back to an athlete (stopped subscription or withheld week). */
const athleteTransferSchema = new Schema(
  {
    type: { type: String, enum: ["stop", "withheld"], required: true },
    subscriptionId: { type: Schema.Types.ObjectId, ref: "Subscription", required: true },
    athleteId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    coachId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    // 0 for a stop refund, which covers the subscription as a whole.
    weekIndex: { type: Number, default: 0 },
    weekEnd: { type: Date, default: null },
    amount: { type: Number, required: true },
    reference: { type: String, default: null },
    transferredAt: { type: Date, default: Date.now },
    transferredBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

// The same money can never be marked as transferred twice.
athleteTransferSchema.index({ subscriptionId: 1, type: 1, weekIndex: 1 }, { unique: true });

export default model("AthleteTransfer", athleteTransferSchema);
