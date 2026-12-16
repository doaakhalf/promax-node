import { Schema, model } from "mongoose";

// A prepaid pack of 8 or 12 one-hour live sessions with ONE coach (the "wallet").
const livePackageSchema = new Schema(
  {
    athleteId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    coachId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    sessions: { type: Number, enum: [8, 12], required: true },
    remaining: { type: Number, required: true, min: 0 },

    // Money (per pack and per session), EGP.
    amount: { type: Number, required: true },
    platformFee: { type: Number, required: true },
    coachNetAmount: { type: Number, required: true },
    pricePerSession: { type: Number, required: true }, // athlete price / session
    coachNetPerSession: { type: Number, required: true },
    // Credit carried over from a converted pack (already paid, not cash).
    creditApplied: { type: Number, default: 0 },
    convertedFromPackageId: { type: Schema.Types.ObjectId, ref: "LiveSessionPackage", default: null },

    currency: { type: String, default: "EGP" },
    paymentMethod: { type: String, enum: ["instapay", "wallet", "bank"], default: "instapay" },
    paymentStatus: {
      type: String,
      enum: ["pending", "active", "rejected", "refunded"],
      default: "pending",
    },
    transactionId: { type: String, default: null },
    paymentImage: { type: String, default: null },
    verifiedAt: { type: Date, default: null },
    verifiedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    rejectionReason: { type: String, default: null },

    status: {
      type: String,
      enum: ["pending", "active", "exhausted", "expired", "rejected", "converted", "cancelled"],
      default: "pending",
      index: true,
    },
    startDate: { type: Date, default: null },
    // Last moment a session can be BOOKED with this pack.
    bookableUntil: { type: Date, default: null },

    // Athlete freezes: no sessions inside [startAt, endAt); bookableUntil was
    // pushed back by the same number of days.
    freezes: {
      type: [
        new Schema(
          {
            startAt: { type: Date, required: true },
            endAt: { type: Date, required: true },
            requestedAt: { type: Date, default: Date.now },
            returnedSessionIds: { type: [Schema.Types.ObjectId], default: [] },
          },
          { _id: false }
        ),
      ],
      default: [],
    },

    // Coach cancellations that happened inside this pack.
    coachCancelCount: { type: Number, default: 0 },
    renewalReminderSentAt: { type: Date, default: null },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

livePackageSchema.index({ athleteId: 1, coachId: 1, status: 1 });

export default model("LiveSessionPackage", livePackageSchema);
