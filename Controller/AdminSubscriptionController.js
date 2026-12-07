import User from "../Models/User.js";
import Subscription from "../Models/Subscription.js";
import WorkoutCalendar from "../Models/WorkoutCalendar.js";
import WorkoutAssignment from "../Models/WorkoutAssignment.js";
import Athlete from "../Models/Athlete.js";
import WorkoutCalendarResource from "../config/Resources/WorkoutCalendarResource.js";
import { getAssignmentById } from "../services/NutritionLibraryService.js";
import SubscriptionPayment from "../Models/SubscriptionPayment.js";
import SubscriptionPaymentResource from "../config/Resources/SubscriptionPaymentResource.js";
import { resetTime } from "../utils/resetTime.js";
import { countDaysInWindow, loadFollowUpDayKeysByAthlete } from "../utils/followUp.js";
import {
  applySubscriptionFreeze,
  applySubscriptionUnfreeze,
  buildFreezeInfo,
  FreezeError,
} from "../utils/subscriptionFreeze.js";
import {
  applySubscriptionStop,
  buildStopInfo,
  previewSubscriptionStop,
  StopError,
} from "../utils/subscriptionStop.js";
import { listStoppedSubscriptions } from "../services/earningsService.js";
import NotificationService from "../services/NotificationService.js";
import { displayName } from "../utils/displayName.js";

const toNumber = (value) => {
  if (value === null || value === undefined) return 0;
  if (typeof value === "number") return value;
  if (typeof value === "string") return parseFloat(value) || 0;
  if (value.$numberDecimal) return parseFloat(value.$numberDecimal) || 0;
  if (typeof value.toString === "function") {
    const asString = value.toString();
    if (asString && asString !== "[object Object]") return parseFloat(asString) || 0;
  }
  return 0;
};

const toTimestamp = (value) => {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : time;
};

const latestIso = (...values) => {
  let best = null;
  for (const value of values) {
    const time = toTimestamp(value);
    if (time == null) continue;
    if (best == null || time >= best) best = time;
  }
  return best == null ? null : new Date(best).toISOString();
};

const attachAssignedTimes = (calendarPayload, assignments) => {
  const assignedAtByDay = new Map();
  const completedAtByDay = new Map();

  const keepLatest = (map, key, value) => {
    const nextTime = toTimestamp(value);
    if (nextTime == null) return;
    const current = map.get(key);
    if (current == null || nextTime >= current) map.set(key, nextTime);
  };

  for (const assignment of assignments) {
    const key = `${assignment.weekNumber}:${assignment.dayNumber}`;
    keepLatest(assignedAtByDay, key, assignment.assignedDate);
    keepLatest(completedAtByDay, key, assignment.completedAt);
  }

  return {
    ...calendarPayload,
    weeks: (calendarPayload.weeks || []).map((week) => ({
      ...week,
      trainingDays: (week.trainingDays || []).map((day) => {
        const key = `${week.weekNumber}:${day.dayNumber}`;
        const assignedAt = assignedAtByDay.get(key);
        const completedAt = completedAtByDay.get(key);
        return {
          ...day,
          assignedAt: assignedAt == null ? null : new Date(assignedAt).toISOString(),
          completedAt: latestIso(day.completedAt, completedAt),
        };
      }),
    })),
  };
};

const pickCalendarForSubscription = (calendars, subscription) => {
  const key = subscription._id.toString();
  const month = new Date(subscription.startDate).getMonth() + 1;
  const year = new Date(subscription.startDate).getFullYear();
  return (
    calendars.find(
      (calendar) =>
        calendar.subscriptionId.toString() === key &&
        calendar.month === month &&
        calendar.year === year
    ) ||
    calendars.find((calendar) => calendar.subscriptionId.toString() === key) ||
    null
  );
};

const calendarMessageRange = (calendars) => {
  let start = null;
  let end = null;
  for (const calendar of calendars) {
    for (const week of calendar.weeks || []) {
      if (!week.startDate || !week.endDate) continue;
      const weekStart = resetTime(week.startDate);
      const weekEnd = resetTime(week.endDate);
      if (!start || weekStart < start) start = weekStart;
      if (!end || weekEnd > end) end = weekEnd;
    }
  }
  return { start, end };
};

const buildWeeksSummary = (calendar, followUpDayKeys = null) => {
  const now = resetTime(new Date());
  const weeks = calendar?.weeks || [];

  return weeks.map((week) => {
    const startDate = resetTime(week.startDate);
    const endDate = resetTime(week.endDate);
    const trainingDays = week.trainingDays || [];
    const assignedDays = trainingDays.filter((day) => day.isAssigned).length;
    const totalDays = trainingDays.length;
    const isCurrent = now >= startDate && now <= endDate;

    return {
      weekNumber: week.weekNumber,
      startDate,
      endDate,
      isOpen: !!week.isOpen,
      isCurrent,
      totalDays,
      assignedDays,
      followUpDays: countDaysInWindow(followUpDayKeys, startDate, endDate),
      complete: totalDays > 0 && assignedDays === totalDays,
      days: trainingDays.map((day) => ({
        dayNumber: day.dayNumber,
        date: resetTime(day.date),
        isAssigned: !!day.isAssigned,
      })),
    };
  });
};

const buildAssignmentStatus = (calendar, followUpDayKeys = null) => {
  const weeks = buildWeeksSummary(calendar, followUpDayKeys);
  const currentWeek = weeks.find((week) => week.isCurrent) || null;

  if (!calendar) {
    return {
      hasCalendar: false,
      currentWeek: null,
      weeks: [],
    };
  }

  return {
    hasCalendar: true,
    currentWeek,
    weeks,
  };
};

export const listCoachesWithSubscriptions = async (req, res) => {
  try {
    const groupedSubscriptions = await Subscription.aggregate([
      { $match: { deletedAt: null } },
      {
        $group: {
          _id: { coachId: "$coachId", status: "$status" },
          count: { $sum: 1 },
        },
      },
    ]);
    const countsByCoach = new Map();
    for (const group of groupedSubscriptions) {
      const id = group._id.coachId?.toString();
      if (!id) continue;
      if (!countsByCoach.has(id)) {
        countsByCoach.set(id, {
          active: 0,
          pending: 0,
          expired: 0,
          rejected: 0,
          refunded: 0,
          other: 0,
          total: 0,
        });
      }
      const counts = countsByCoach.get(id);
      const count = group.count;
      counts.total += count;
      if (group._id.status === "active") counts.active += count;
      else if (group._id.status === "pending") counts.pending += count;
      else if (group._id.status === "expired") counts.expired += count;
      else if (group._id.status === "rejected") counts.rejected += count;
      else if (group._id.status === "refunded") counts.refunded += count;
      else counts.other += count;
    }

    const coachIds = [...countsByCoach.keys()];
    const coaches = await User.find({ _id: { $in: coachIds } })
      .select("firstName lastName email phoneNumber profileImage status")
      .lean();

    const userById = new Map(coaches.map((coach) => [coach._id.toString(), coach]));

    const data = coachIds
      .map((id) => {
        const user = userById.get(id);
        const counts = countsByCoach.get(id);
        return {
          id,
          name: user
            ? `${user.firstName || ""} ${user.lastName || ""}`.trim()
            : "Unknown coach",
          email: user?.email || null,
          phone: user?.phoneNumber || null,
          status: user?.status || null,
          counts,
        };
      })
      .sort((a, b) => (b.counts?.rejected || 0) - (a.counts?.rejected || 0)
        || (b.counts?.active || 0) - (a.counts?.active || 0)
        || String(a.id).localeCompare(String(b.id)));

    return res.status(200).json({ status: "success", data });
  } catch (error) {
    return res.status(500).json({ status: "error", message: error.message });
  }
};

export const getCoachSubscriptionTrainees = async (req, res) => {
  try {
    const { coachId } = req.params;
    const statusFilter = req.query.status;

    const coach = await User.findById(coachId)
      .select("firstName lastName email phoneNumber status")
      .lean();
    if (!coach) {
      return res.status(404).json({ status: "error", message: "Coach not found" });
    }

    const query = { coachId, deletedAt: null };
    if (statusFilter) query.status = statusFilter;

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
    const [subscriptions, total] = await Promise.all([
      Subscription.find(query)
        .select(
          "athleteId subscriptionPlan status paymentStatus amount platformFee coachNetAmount currency startDate endDate metadata"
        )
        .populate({
          path: "athleteId",
          select: "firstName lastName email phoneNumber profileImage gender",
        })
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Subscription.countDocuments(query),
    ]);

    const validSubscriptions = subscriptions.filter((sub) => sub.athleteId?._id);
    const athleteUserIds = [
      ...new Set(validSubscriptions.map((sub) => sub.athleteId._id.toString())),
    ];
    const subscriptionIds = validSubscriptions.map((sub) => sub._id);

    const [athleteRecords, calendars] = await Promise.all([
      Athlete.find({ userId: { $in: athleteUserIds } }).lean(),
      WorkoutCalendar.find({
        coachId,
        subscriptionId: { $in: subscriptionIds },
        deletedAt: null,
      }).lean(),
    ]);

    const athleteDataMap = new Map(
      athleteRecords.map((athlete) => [athlete.userId.toString(), athlete])
    );
    const { start: messageRangeStart, end: messageRangeEnd } = calendarMessageRange(calendars);
    const followUpDaysByAthlete = await loadFollowUpDayKeysByAthlete(
      coachId,
      athleteUserIds,
      messageRangeStart,
      messageRangeEnd
    );

    const trainees = validSubscriptions.map((sub) => {
      const athleteId = sub.athleteId._id.toString();
      const athleteData = athleteDataMap.get(athleteId);
      const calendar = pickCalendarForSubscription(calendars, sub);
      const followUpDayKeys = followUpDaysByAthlete.get(athleteId) ?? null;

      return {
        subscriptionId: sub._id,
        athlete: {
          id: sub.athleteId._id,
          name: `${sub.athleteId.firstName} ${sub.athleteId.lastName || ""}`.trim(),
          email: sub.athleteId.email,
          phoneNumber: sub.athleteId.phoneNumber,
          profileImage: sub.athleteId.profileImage,
          gender: sub.athleteId.gender || null,
          trainingFrequency: athleteData?.trainingFrequency || null,
        },
        subscription: {
          plan: sub.subscriptionPlan,
          status: sub.status,
          paymentStatus: sub.paymentStatus,
          amount: toNumber(sub.amount),
          platformFee: toNumber(sub.platformFee),
          coachNetAmount: toNumber(sub.coachNetAmount),
          currency: sub.currency,
          startDate: resetTime(sub.startDate),
          endDate: resetTime(sub.endDate),
          freeze: buildFreezeInfo(sub),
          stop: buildStopInfo(sub),
        },
        workoutCalendar: buildAssignmentStatus(calendar, followUpDayKeys),
      };
    });

    return res.status(200).json({
      status: "success",
      coach: {
        id: coach._id,
        name: `${coach.firstName || ""} ${coach.lastName || ""}`.trim(),
        email: coach.email,
        phone: coach.phoneNumber,
        status: coach.status,
      },
      count: trainees.length,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
      data: trainees,
    });
  } catch (error) {
    return res.status(500).json({ status: "error", message: error.message });
  }
};

export const getCoachAthleteCalendar = async (req, res) => {
  try {
    const { coachId, athleteId } = req.params;

    const subscription = await Subscription.findOne({
      coachId,
      athleteId,
      deletedAt: null,
      status: { $in: ["active", "pending", "expired", "paused"] },
    }).sort({ createdAt: -1 });

    if (!subscription) {
      return res.status(404).json({ status: "error", message: "Subscription not found" });
    }

    const calendar = await WorkoutCalendar.findOne({
      coachId,
      athleteId,
      subscriptionId: subscription._id,
      deletedAt: null,
    }).populate("weeks.trainingDays.workoutId", "name description workoutType");

    if (!calendar) {
      return res.status(404).json({
        status: "error",
        message: "No workout calendar for this trainee yet",
      });
    }

    const [nutritionPlan, assignments] = await Promise.all([
      getAssignmentById(subscription.nutritionAssignmentId),
      WorkoutAssignment.find({
        calendarId: calendar._id,
        deletedAt: null,
      })
        .select("weekNumber dayNumber assignedDate completedAt")
        .lean(),
    ]);

    const calendarPayload = attachAssignedTimes(
      WorkoutCalendarResource.single(calendar, subscription),
      assignments
    );

    return res.status(200).json({
      status: "success",
      data: {
        ...calendarPayload,
        nutrition: {
          file: subscription.nutritionFile || null,
          text: subscription.nutritionText || null,
        },
        nutritionPlan,
      },
    });
  } catch (error) {
    return res.status(500).json({ status: "error", message: error.message });
  }
};

export const freezeSubscription = async (req, res) => {
  try {
    const { subscriptionId } = req.params;
    const { freezeStart, freezeEnd } = req.body || {};

    const subscription = await Subscription.findOne({
      _id: subscriptionId,
      deletedAt: null,
    });

    if (!subscription) {
      return res.status(404).json({
        status: "error",
        message: "Subscription not found",
      });
    }

    const result = await applySubscriptionFreeze({
      subscription,
      freezeStart,
      freezeEnd,
      adminId: req.userId,
    });

    return res.status(200).json({
      status: "success",
      message: `Subscription frozen for ${result.days} day(s)`,
      data: {
        subscriptionId: result.subscription._id,
        startDate: resetTime(result.subscription.startDate),
        endDate: resetTime(result.subscription.endDate),
        status: result.subscription.status,
        freeze: result.freeze,
        shiftedWeekNumbers: result.shiftedWeekNumbers,
      },
    });
  } catch (error) {
    if (error instanceof FreezeError) {
      return res.status(error.statusCode).json({
        status: "error",
        message: error.message,
      });
    }
    return res.status(500).json({ status: "error", message: error.message });
  }
};

export const unfreezeSubscription = async (req, res) => {
  try {
    const { subscriptionId } = req.params;

    const subscription = await Subscription.findOne({
      _id: subscriptionId,
      deletedAt: null,
    });

    if (!subscription) {
      return res.status(404).json({
        status: "error",
        message: "Subscription not found",
      });
    }

    const result = await applySubscriptionUnfreeze({
      subscription,
      adminId: req.userId,
    });

    return res.status(200).json({
      status: "success",
      message: `Unfroze ${result.remainingDaysReversed} remaining day(s)`,
      data: {
        subscriptionId: result.subscription._id,
        startDate: resetTime(result.subscription.startDate),
        endDate: resetTime(result.subscription.endDate),
        status: result.subscription.status,
        freeze: result.freeze,
        remainingDaysReversed: result.remainingDaysReversed,
        shiftedWeekNumbers: result.shiftedWeekNumbers,
      },
    });
  } catch (error) {
    if (error instanceof FreezeError) {
      return res.status(error.statusCode).json({
        status: "error",
        message: error.message,
      });
    }
    return res.status(500).json({ status: "error", message: error.message });
  }
};

export const listProcessedSubscriptionPayments = async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
    const statusFilter = req.query.status;
    const query = {
      deletedAt: null,
      status: statusFilter && statusFilter !== "pending"
        ? statusFilter
        : { $nin: ["pending"] },
    };

    const [payments, total] = await Promise.all([
      SubscriptionPayment.find(query)
        .select("subscriptionId paymentImage uploadedAt verifiedAt verifiedBy status rejectionReason deletedAt")
        .populate({
          path: "subscriptionId",
          select: "subscriptionPlan amount platformFee coachNetAmount currency paymentMethod transactionId startDate endDate renewalDate coachId athleteId status metadata",
          populate: [
            { path: "coachId", select: "firstName lastName email phoneNumber profileImage" },
            { path: "athleteId", select: "firstName lastName email phoneNumber profileImage" },
          ],
        })
        .sort({ updatedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      SubscriptionPayment.countDocuments(query),
    ]);

    return res.status(200).json({
      success: true,
      data: SubscriptionPaymentResource.collection(payments),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};


const sendStopError = (res, error) =>
  res
    .status(error instanceof StopError ? error.statusCode : 500)
    .json({ status: "error", message: error.message });

// The reason is for admins only: it is deliberately left out of this notification.
const notifyCoachOfStop = async (subscription, adminId) => {
  const athlete = await User.findById(subscription.athleteId).select("firstName lastName email").lean();
  const athleteName = displayName(athlete);
  const stopDate = resetTime(subscription.metadata.stop.stopDate).toISOString().slice(0, 10);
  await NotificationService.sendNotification({
    recipientId: subscription.coachId,
    senderId: adminId,
    type: "subscription_stopped",
    title: "⛔ تم إيقاف اشتراك متدرب",
    message: `تم إيقاف اشتراك المتدرب ${athleteName} بداية من ${stopDate}. الأسابيع المنتهية قبل هذا التاريخ تُحسب ضمن أرباحك حسب قواعد التعيين والمتابعة.`,
    data: {
      subscriptionId: subscription._id.toString(),
      coachId: subscription.coachId.toString(),
      athleteId: subscription.athleteId.toString(),
      athleteName,
      stopDate,
    },
  });
};

export const previewStopSubscription = async (req, res) => {
  try {
    const data = await previewSubscriptionStop({
      subscriptionId: req.params.subscriptionId,
      stopDate: req.query.stopDate,
    });
    return res.status(200).json({ status: "success", data });
  } catch (error) {
    return sendStopError(res, error);
  }
};

export const stopSubscription = async (req, res) => {
  try {
    const { stopDate, reason } = req.body || {};
    const subscription = await applySubscriptionStop({
      subscriptionId: req.params.subscriptionId,
      stopDate,
      reason,
      adminId: req.userId,
    });

    try {
      await notifyCoachOfStop(subscription, req.userId);
    } catch (error) {
      console.error("Error sending subscription stop notification:", error);
    }

    const stop = buildStopInfo(subscription);
    return res.status(200).json({
      status: "success",
      message: stop.isScheduled
        ? "Subscription scheduled to stop"
        : "Subscription stopped",
      data: { subscriptionId: subscription._id, status: subscription.status, stop },
    });
  } catch (error) {
    return sendStopError(res, error);
  }
};

export const listStopped = async (req, res) => {
  try {
    const { coachId, from, to, page, limit } = req.query;
    const result = await listStoppedSubscriptions({ coachId, from, to, page, limit });
    return res.status(200).json({
      success: true,
      data: result.items,
      summary: result.summary,
      pagination: result.pagination,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};
