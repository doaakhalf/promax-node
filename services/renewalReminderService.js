import Subscription from "../Models/Subscription.js";
import LiveSessionPackage from "../Models/LiveSessionPackage.js";
import User from "../Models/User.js";
import NotificationService from "./NotificationService.js";
import { resetTime } from "../utils/resetTime.js";
import { displayName } from "../utils/displayName.js";
import { subscriptionPlanLabel } from "../utils/coachNetAmount.js";

/**
 * "Your plan ends soon" one week before the end, to the athlete AND the admin,
 * for regular subscriptions and for live-session packages. It is meant to
 * bring the athlete back to renew. Each plan is reminded once (a flag on the
 * document, claimed atomically), so running this often is safe.
 */
export const RENEWAL_REMINDER_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const notify = async (payload) => {
  try {
    await NotificationService.sendNotification(payload);
  } catch (err) {
    console.error("[renewalReminder] notification failed", err?.message);
  }
};

const formatDay = (date) =>
  new Intl.DateTimeFormat("ar-EG", { timeZone: "Africa/Cairo", day: "numeric", month: "long" }).format(
    new Date(date)
  );

const leftText = (days) => {
  if (days <= 0) return "ينتهي اليوم";
  if (days === 1) return "باقي يوم واحد";
  if (days === 2) return "باقي يومين";
  return `باقي ${days} أيام`;
};

const loadNames = async (ids) => {
  const users = await User.find({ _id: { $in: ids } }).select("firstName lastName").lean();
  return new Map(users.map((u) => [String(u._id), displayName(u)]));
};

const remindSubscriptions = async (now, dryRun) => {
  const today = resetTime(now);
  const horizon = new Date(today.getTime() + RENEWAL_REMINDER_DAYS * DAY_MS);
  const due = await Subscription.find({
    deletedAt: null,
    status: "active",
    paymentStatus: "active",
    // A weekly plan lasts only 7 days: a reminder would come the day it starts.
    subscriptionPlan: { $ne: "weekly" },
    renewalReminderSentAt: null,
    // Not one that an admin is already stopping.
    "metadata.stop.stopDate": null,
    endDate: { $gte: today, $lte: horizon },
  })
    .select("_id coachId athleteId endDate subscriptionPlan")
    .lean();
  if (!due.length) return { due: 0, sent: 0 };

  let sent = 0;
  if (dryRun) return { due: due.length, sent: 0 };
  const names = await loadNames(due.flatMap((s) => [s.coachId, s.athleteId]));

  for (const sub of due) {
    const claimed = await Subscription.findOneAndUpdate(
      { _id: sub._id, renewalReminderSentAt: null },
      { $set: { renewalReminderSentAt: now } },
      { returnDocument: "after" }
    );
    if (!claimed) continue;

    // Already renewed (a newer plan with the same coach): nothing to remind.
    const renewed = await Subscription.exists({
      _id: { $ne: sub._id },
      athleteId: sub.athleteId,
      coachId: sub.coachId,
      deletedAt: null,
      status: { $in: ["active", "pending"] },
      endDate: { $gt: sub.endDate },
    });
    if (renewed) continue;

    const days = Math.round((new Date(sub.endDate) - today) / DAY_MS);
    const coach = names.get(String(sub.coachId)) || "";
    const athlete = names.get(String(sub.athleteId)) || "";
    const data = {
      subscriptionId: sub._id.toString(),
      coachId: String(sub.coachId),
      athleteId: String(sub.athleteId),
      endDate: sub.endDate,
    };
    await notify({
      recipientId: sub.athleteId,
      type: "subscription_expiring",
      title: "اشتراكك على وشك الانتهاء",
      message: `اشتراكك مع المدرب ${coach} هينتهي يوم ${formatDay(sub.endDate)} (${leftText(days)}). جدّد اشتراكك عشان تكمّل تمارينك من غير توقف.`,
      data,
    });
    await notify({
      recipientId: process.env.ADMIN_USER_ID,
      type: "subscription_expiring",
      title: "اشتراك قارب على الانتهاء",
      message: `اشتراك ${subscriptionPlanLabel(sub.subscriptionPlan)} للرياضي ${athlete} مع المدرب ${coach} هينتهي يوم ${formatDay(sub.endDate)} (${leftText(days)}).`,
      data,
    });
    sent += 1;
  }
  return { due: due.length, sent };
};

const remindLivePackages = async (now, dryRun) => {
  const horizon = new Date(now.getTime() + RENEWAL_REMINDER_DAYS * DAY_MS);
  const due = await LiveSessionPackage.find({
    deletedAt: null,
    status: "active",
    renewalReminderSentAt: null,
    bookableUntil: { $gt: now, $lte: horizon },
  })
    .select("_id coachId athleteId remaining sessions bookableUntil")
    .lean();
  if (!due.length) return { due: 0, sent: 0 };

  let sent = 0;
  if (dryRun) return { due: due.length, sent: 0 };
  const names = await loadNames(due.flatMap((p) => [p.coachId, p.athleteId]));

  for (const pack of due) {
    const claimed = await LiveSessionPackage.findOneAndUpdate(
      { _id: pack._id, renewalReminderSentAt: null },
      { $set: { renewalReminderSentAt: now } },
      { returnDocument: "after" }
    );
    if (!claimed) continue;

    // Already bought another package with this coach: nothing to remind.
    const renewed = await LiveSessionPackage.exists({
      _id: { $ne: pack._id },
      athleteId: pack.athleteId,
      coachId: pack.coachId,
      deletedAt: null,
      status: { $in: ["pending", "active"] },
    });
    if (renewed) continue;

    const days = Math.ceil((new Date(pack.bookableUntil) - now) / DAY_MS);
    const coach = names.get(String(pack.coachId)) || "";
    const athlete = names.get(String(pack.athleteId)) || "";
    const data = {
      packageId: pack._id.toString(),
      coachId: String(pack.coachId),
      athleteId: String(pack.athleteId),
      bookableUntil: pack.bookableUntil,
      remaining: pack.remaining,
    };
    await notify({
      recipientId: pack.athleteId,
      type: "live_package_expiring",
      title: "باقة الجلسات الأونلاين على وشك الانتهاء",
      message:
        `باقة جلساتك الأونلاين مع المدرب ${coach} هتنتهي يوم ${formatDay(pack.bookableUntil)} (${leftText(days)}). ` +
        (pack.remaining > 0
          ? `لسه فاضل لك ${pack.remaining} جلسة، احجزها قبل ما الباقة تخلص، ولو عايز تكمّل جدّد باقتك.`
          : "جدّد باقتك عشان تكمّل جلساتك مع المدرب."),
      data,
    });
    await notify({
      recipientId: process.env.ADMIN_USER_ID,
      type: "live_package_expiring",
      title: "باقة جلسات أونلاين قاربت على الانتهاء",
      message: `باقة جلسات الرياضي ${athlete} مع المدرب ${coach} هتنتهي يوم ${formatDay(pack.bookableUntil)} (${leftText(days)}) وفاضل فيها ${pack.remaining} من ${pack.sessions} جلسة.`,
      data,
    });
    sent += 1;
  }
  return { due: due.length, sent };
};

export const sendRenewalReminders = async ({ now = new Date(), dryRun = false } = {}) => {
  const subscriptions = await remindSubscriptions(now, dryRun);
  const livePackages = await remindLivePackages(now, dryRun);
  const summary = { subscriptions, livePackages, dryRun };
  console.log("[renewalReminders]", JSON.stringify(summary));
  return summary;
};
