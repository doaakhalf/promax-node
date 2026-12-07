import Subscription from "../Models/Subscription.js";
import WorkoutCalendar from "../Models/WorkoutCalendar.js";
import CoachPayout from "../Models/CoachPayout.js";
import AthleteTransfer from "../Models/AthleteTransfer.js";
import { expireEndedSubscriptions } from "../services/subscriptionExpiryService.js";
import { getBillingWeeks } from "./billingWeeks.js";
import {
  decimalToNumber,
  getPlanWeekCount,
  resolveSubscriptionAmounts,
  toMoney,
} from "./coachNetAmount.js";
import { compareDates, resetTime } from "./resetTime.js";

export class StopError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = "StopError";
    this.statusCode = statusCode;
  }
}

export const getStopRecord = (subscription) =>
  subscription?.metadata?.stop?.stopDate ? subscription.metadata.stop : null;

/** A week that had not finished before the stop date belongs to the athlete. */
export const isWeekStopped = (subscription, week) => {
  const stop = getStopRecord(subscription);
  return !!stop && compareDates(week.billingWeekEnd, stop.stopDate) >= 0;
};

/** Admin view of a stop. Contains the reason: never return it to coach or athlete APIs. */
export const buildStopInfo = (subscription) => {
  const stop = getStopRecord(subscription);
  if (!stop) return null;
  return {
    stopDate: resetTime(stop.stopDate),
    reason: stop.reason || null,
    stoppedAt: stop.stoppedAt || null,
    totalWeeks: stop.totalWeeks,
    refundedWeeks: stop.refundedWeeks,
    refundAmount: stop.refundAmount,
    refundPlatformFee: stop.refundPlatformFee,
    refundCoachShare: stop.refundCoachShare,
    // Still active until the stop date arrives and the daily cron ends it.
    isScheduled: subscription.status === "active",
  };
};

const loadStoppable = async (subscriptionId) => {
  const subscription = await Subscription.findOne({ _id: subscriptionId, deletedAt: null });
  if (!subscription) throw new StopError(404, "Subscription not found");
  if (getStopRecord(subscription)) {
    throw new StopError(400, "Subscription is already stopped");
  }
  if (subscription.status !== "active") {
    throw new StopError(400, "Only active subscriptions can be stopped");
  }
  return subscription;
};

const buildStopQuote = async (subscription, stopDateInput) => {
  const stopDate = stopDateInput ? resetTime(stopDateInput) : null;
  if (!stopDate || Number.isNaN(stopDate.getTime())) {
    throw new StopError(400, "A valid stopDate is required");
  }

  const startDate = resetTime(subscription.startDate);
  const endDate = resetTime(subscription.endDate);
  if (compareDates(stopDate, startDate) < 0 || compareDates(stopDate, endDate) > 0) {
    throw new StopError(
      400,
      `stopDate must be between ${startDate.toISOString().slice(0, 10)} and ${endDate.toISOString().slice(0, 10)}`
    );
  }

  const calendar = await WorkoutCalendar.findOne({
    subscriptionId: subscription._id,
    deletedAt: null,
  }).lean();
  const weeks = getBillingWeeks(subscription, calendar);
  const cancelled = weeks.filter((week) => compareDates(week.billingWeekEnd, stopDate) >= 0);
  if (!cancelled.length) {
    throw new StopError(400, "No weeks are left to cancel from this date");
  }

  const paidPayouts = await CoachPayout.find({
    deletedAt: null,
    status: "paid",
    "lineItems.subscriptionId": subscription._id,
  }).lean();
  let lastPaidEnd = null;
  for (const payout of paidPayouts) {
    for (const item of payout.lineItems || []) {
      if (!item.isEligible || String(item.subscriptionId) !== String(subscription._id)) continue;
      if (compareDates(item.billingWeekEnd, stopDate) < 0) continue;
      if (!lastPaidEnd || compareDates(item.billingWeekEnd, lastPaidEnd) > 0) {
        lastPaidEnd = resetTime(item.billingWeekEnd);
      }
    }
  }
  if (lastPaidEnd) {
    const earliest = new Date(lastPaidEnd);
    earliest.setUTCDate(earliest.getUTCDate() + 1);
    throw new StopError(
      400,
      `The coach was already paid for a week after this date. Earliest stop date is ${earliest.toISOString().slice(0, 10)}`
    );
  }

  // A withheld week already sent to the athlete would otherwise be refunded a second time.
  const transferred = await AthleteTransfer.find({
    subscriptionId: subscription._id,
    type: "withheld",
    weekEnd: { $gte: stopDate },
  })
    .sort({ weekEnd: -1 })
    .lean();
  if (transferred.length) {
    const earliest = resetTime(transferred[0].weekEnd);
    earliest.setUTCDate(earliest.getUTCDate() + 1);
    throw new StopError(
      400,
      `The athlete already received money for a week after this date. Earliest stop date is ${earliest.toISOString().slice(0, 10)}`
    );
  }

  const { amount, platformFee, coachNetAmount } = resolveSubscriptionAmounts(subscription);
  const totalWeeks = Math.max(getPlanWeekCount(subscription.subscriptionPlan), weeks.length);
  const refundedWeeks = cancelled.length;
  const refundAmount = toMoney((amount * refundedWeeks) / totalWeeks);
  const refundPlatformFee = toMoney((platformFee * refundedWeeks) / totalWeeks);

  return {
    stopDate,
    startDate,
    endDate,
    amount,
    platformFee,
    coachNetAmount,
    totalWeeks,
    coachWeeks: totalWeeks - refundedWeeks,
    refundedWeeks,
    refundAmount,
    refundPlatformFee,
    refundCoachShare: toMoney(refundAmount - refundPlatformFee),
  };
};

export const previewSubscriptionStop = async ({ subscriptionId, stopDate }) =>
  buildStopQuote(await loadStoppable(subscriptionId), stopDate);

/** Draft payouts store line items, so cancelled weeks must be removed before mark-paid. */
const removeCancelledWeeksFromDrafts = async (subscription) => {
  const drafts = await CoachPayout.find({
    deletedAt: null,
    status: { $in: ["pending", "processing"] },
    "lineItems.subscriptionId": subscription._id,
  });

  for (const draft of drafts) {
    let changed = false;
    for (const item of draft.lineItems) {
      if (String(item.subscriptionId) !== String(subscription._id)) continue;
      if (!item.isEligible || !isWeekStopped(subscription, item)) continue;
      item.isEligible = false;
      item.ineligibleReason = "subscription_stopped";
      item.allocatedAmount = 0;
      item.withheldAmount = 0;
      changed = true;
    }
    if (!changed) continue;

    draft.amount = toMoney(
      draft.lineItems
        .filter((item) => item.isEligible)
        .reduce((sum, item) => sum + decimalToNumber(item.allocatedAmount), 0)
    );
    if (decimalToNumber(draft.amount) <= 0) draft.deletedAt = new Date();
    await draft.save();
  }
};

/**
 * Stop a subscription for good from `stopDate` (first day without service).
 * Weeks not finished before that date are refunded to the athlete in full.
 * A future date keeps the subscription active until the daily cron ends it.
 */
export const applySubscriptionStop = async ({ subscriptionId, stopDate, reason, adminId }) => {
  const trimmedReason = typeof reason === "string" ? reason.trim() : "";
  if (!trimmedReason) throw new StopError(400, "reason is required");

  const subscription = await loadStoppable(subscriptionId);
  const quote = await buildStopQuote(subscription, stopDate);

  const metadata = {
    ...(subscription.metadata && typeof subscription.metadata === "object"
      ? subscription.metadata
      : {}),
    stop: {
      stopDate: quote.stopDate,
      reason: trimmedReason,
      stoppedAt: new Date(),
      stoppedByAdminId: adminId || null,
      totalWeeks: quote.totalWeeks,
      refundedWeeks: quote.refundedWeeks,
      refundAmount: quote.refundAmount,
      refundPlatformFee: quote.refundPlatformFee,
      refundCoachShare: quote.refundCoachShare,
    },
  };

  // Conditional write: two concurrent requests cannot both stop it.
  const { modifiedCount } = await Subscription.updateOne(
    { _id: subscription._id, status: "active", "metadata.stop.stopDate": null },
    { $set: { metadata } }
  );
  if (!modifiedCount) throw new StopError(400, "Subscription is already stopped");
  subscription.metadata = metadata;

  await removeCancelledWeeksFromDrafts(subscription);

  if (compareDates(quote.stopDate, new Date()) <= 0) {
    await expireEndedSubscriptions({ subscriptionId: subscription._id });
  }

  return Subscription.findById(subscription._id);
};
