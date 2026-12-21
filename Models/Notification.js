import { Schema, model } from "mongoose";

const notificationSchema = new Schema({
  recipientId: {
    type: Schema.Types.ObjectId,
    ref: "User",
    required: true,
    index: true
  },
  senderId: {
    type: Schema.Types.ObjectId,
    ref: "User",
    default: null
  },
  type: {
    type: String,
    enum: [
      "workout_assigned",
      "workout_completed",
      "subscription_approved",
      "subscription_rejected",
      "subscription_refunded",
      "subscription_stopped",
      "subscription_request",
      "payment_verified",
      "payout_paid",
      "coach_activated",
      "coach_deactivated",
      "coach_registered",
      "chat_message",
      "profile_view",
      "general",
      "nutrition_updated",
      "nutrition_added",
      "nutrition_plan_assigned",
      "nutrition_plan_updated",
      "profile_review_approved",
      "profile_review_rejected",
      "profile_review_submitted",
      "intro_video_submitted",
      "intro_video_approved",
      "intro_video_rejected",
      "intro_video_changes_requested",
      "live_package_request",
      "live_package_approved",
      "live_package_rejected",
      "live_package_frozen",
      "live_package_expiring",
      "subscription_expiring",
      "live_session_booked",
      "live_session_cancelled",
      "live_session_reminder",
      "live_session_starting",
      "live_session_joined",
      "live_session_rejoined",
      "live_session_ended",
      "live_session_no_show",
      "live_session_completed",
      "live_session_workouts",
      "live_credit_restored",
      "live_coach_warning",
      "live_capture_attempt",
      "engagement_nudge"
    ],
    required: true
  },
  title: {
    type: String,
    required: true
  },
  message: {
    type: String,
    required: true
  },
  data: {
    type: Schema.Types.Mixed,
    default: {}
  },
  isRead: {
    type: Boolean,
    default: false
  },
  readAt: {
    type: Date,
    default: null
  }
}, {
  timestamps: true
});

notificationSchema.index({ recipientId: 1, isRead: 1 });
notificationSchema.index({ recipientId: 1, createdAt: -1 });

const Notification = model("Notification", notificationSchema);

export default Notification;